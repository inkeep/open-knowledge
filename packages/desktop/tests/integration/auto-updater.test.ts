import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import type { OutgoingHttpHeaders } from 'node:http';
import { MANUAL_CHECK_WATCHDOG_MS } from '@inkeep/openknowledge-core';
import { thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';
import { DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { settingsFileStore } from '@inkeep/openknowledge-server';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { expectKnownBug } from '../../../../test-support/known-bug.vitest.test-helper';
import { createDeviceSettings } from '../../../cli/src/background-host/endpoint/device-settings.ts';
import {
  bootAutoUpdater,
  buildCheckNowResultFromError,
  type DispatchKind,
  INSTALL_FAILURE_MAX_SURFACES,
  type IpcMainLike,
  installReached,
  isClassifiedUpdaterError,
  MACOS_QUIT_HANDOFF_MS,
  MACOS_RELAUNCH_WATCHDOG_MS,
  MANUAL_CHECK_TIMED_OUT_MESSAGE,
  POST_UPDATE_QUIET_MS,
  proxyFeedForVariant,
  RELAUNCH_REFRESH_CHECK_MS,
  RELAUNCH_REFRESH_DOWNLOAD_MS,
  RELAUNCH_WATCHDOG_MS,
  releaseUrlFor,
  STUCK_HINT_DOWNLOAD_URL,
  STUCK_HINT_THRESHOLD_MS,
  shouldFallBackFromProxy,
  startAutoUpdater,
  UPDATE_CHECK_DEADLINE_MS,
  UPDATE_CHECK_FAILED_MESSAGE,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_JITTER_MS,
  UPDATE_CHECK_WEDGED_MESSAGE,
  UPDATE_DOWNLOAD_FAILED_MESSAGE,
  type UpdaterLike,
  versionAtLeast,
} from '../../src/main/auto-updater.ts';
import { installCloudCloseGuard } from '../../src/main/cloud/close-guard.ts';
import {
  SIGNED_OUT,
  startAnsweringEndpoint,
} from '../../src/main/endpoint-client/endpoint-client.test-helper.ts';
import {
  createMainSettingsClient,
  type MainEndpoint,
} from '../../src/main/endpoint-client/main-endpoint-client.ts';
import { createNativeUpdateRisk } from '../../src/main/native-update-risk.ts';
import {
  type AppState,
  emptyState,
  evaluateSchemaCompatibility,
  MAX_SUPPORTED_SCHEMA_VERSION,
  type UpdateChannel,
} from '../../src/main/state-store.ts';
import {
  replayUpdateNoticesOnEveryLoad,
  type UpdateNoticeReplayTarget,
} from '../../src/main/update-notice-replay.ts';
import { createUpdatePreparation } from '../../src/main/update-preparation.ts';
import { DESKTOP_VARIANTS } from '../../src/shared/desktop-variant.ts';
import type { SendableWebContents } from '../../src/shared/ipc-send.ts';
import { manualDownloadUrl } from '../../src/shared/release-links.ts';
import { FakeUpdater, startCloudUpdateSettings } from './update-settings.test-helper.ts';

async function followDeviceSettings(
  device: ReturnType<typeof startCloudUpdateSettings>,
  entries = DEVICE_SETTINGS,
) {
  let refresh = () => {};
  let endpointChanged = () => {};
  const service = createDeviceSettings({
    settings: entries,
    store: settingsFileStore(thisComputersSettingsFile(device.paths)),
    changed: () => refresh(),
  });
  const account = {
    read: async () => ({ kind: 'settings' as const, settings: { settings: {} } }),
    change: async () => {
      throw new Error('unexpected account write');
    },
  };
  const { endpoint } = await startAnsweringEndpoint(async () => SIGNED_OUT, account, service);
  let serving: MainEndpoint | null = endpoint.value;
  const client = createMainSettingsClient(() => serving);
  const stop = device.settings.follow({
    endpoint: {
      current: () => serving,
      subscribe(listener) {
        endpointChanged = listener;
        return () => {};
      },
    },
    client,
    changes: {
      onPersonalSettingsChanged(listener) {
        refresh = listener;
        return () => {};
      },
    },
  });
  onTestFinished(stop);
  return {
    refresh: () => refresh(),
    setConnected(connected: boolean) {
      serving = connected ? endpoint.value : null;
      endpointChanged();
    },
    async setMode(value: 'automatic' | 'manual') {
      await client.device.settings.update({ set: { 'updates.mode': value } });
      await expect
        .poll(() => device.settings.read('updates.mode').answeredEntry?.value)
        .toBe(value);
    },
  };
}

interface SendTarget {
  webContents: SendableWebContents;
}

class FakeNativeUpdater extends EventEmitter {
  checkForUpdates = vi.fn(() => {
    this.emit('update-downloaded');
  });
}

async function plainQuit(handle: ReturnType<typeof startAutoUpdater>): Promise<void> {
  await handle.handOffForQuit();
  handle.recordInstallHandoffOnQuit();
}

async function rejectAfterErrorEvent(updater: FakeUpdater, err: Error): Promise<never> {
  await Promise.resolve();
  updater.emit('error', err);
  throw err;
}

interface FakeIpc extends IpcMainLike {
  handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>;
  invoke(channel: string, ...args: unknown[]): unknown;
}

function makeFakeIpc(): FakeIpc {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  return {
    handlers,
    handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void {
      if (handlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      handlers.set(channel, listener);
    },
    removeHandler(channel: string): void {
      handlers.delete(channel);
    },
    invoke(channel: string, ...args: unknown[]): unknown {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`no handler for ${channel}`);
      return handler({}, ...args);
    },
  } as FakeIpc;
}

interface CapturedSend {
  channel: string;
  payload: unknown;
}

function makeFakeWindow(captured: CapturedSend[]): SendTarget {
  return {
    webContents: {
      send: (channel: string, ...args: unknown[]) => {
        captured.push({ channel, payload: args[0] });
      },
    },
  };
}

function manualCheckPhases(rig: TestRig): Array<'started' | 'settled'> {
  return rig.captured
    .filter((entry) => entry.channel === 'ok:update:manual-check')
    .map((entry) => (entry.payload as { phase: 'started' | 'settled' }).phase);
}

interface FakeClock {
  timers: Map<symbol, { cb: () => void; ms: number; state: 'live' | 'cleared' | 'fired' }>;
  setTimeout: ReturnType<typeof vi.fn>;
  clearTimeout: ReturnType<typeof vi.fn>;
  fireLast: () => void;
  lastCallback: (() => void) | null;
  lastHandle: symbol | null;
  lastMs: number | null;
}

function makeFakeClock(): FakeClock {
  const clock: FakeClock = {
    timers: new Map(),
    setTimeout: vi.fn(() => Symbol('timer-handle')),
    clearTimeout: vi.fn(() => {}),
    fireLast: () => {
      for (const timer of [...clock.timers.values()].reverse()) {
        if (timer.state !== 'live') continue;
        timer.state = 'fired';
        timer.cb();
        return;
      }
      throw new Error('no live timer registered');
    },
    lastCallback: null,
    lastHandle: null,
    lastMs: null,
  };
  clock.setTimeout = vi.fn((cb: () => void, ms: number) => {
    clock.lastCallback = cb;
    clock.lastMs = ms;
    const handle = Symbol('timer-handle');
    clock.timers.set(handle, { cb, ms, state: 'live' });
    clock.lastHandle = handle;
    return handle as unknown as ReturnType<typeof setTimeout>;
  });
  clock.clearTimeout = vi.fn((h: unknown) => {
    const timer = typeof h === 'symbol' ? clock.timers.get(h) : undefined;
    if (timer) timer.state = 'cleared';
    if (h === clock.lastHandle) {
      clock.lastCallback = null;
      clock.lastHandle = null;
    }
  });
  return clock;
}

interface TestRig {
  device: ReturnType<typeof startCloudUpdateSettings>;
  changeMode(value: 'manual' | 'automatic'): Promise<void>;
  updater: FakeUpdater;
  native: FakeNativeUpdater;
  ipc: FakeIpc;
  clock: FakeClock;
  captured: CapturedSend[];
  windows: CapturedSend[][];
  state: AppState;
  failNextPersist: boolean;
  dispatches: DispatchKind[];
  now: Date;
  logger: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
  };
}

function makeRig(
  overrides?: Partial<AppState> & {
    deviceFile?: string;
    appVersion?: string;
    buildChannel?: Parameters<typeof startAutoUpdater>[0]['buildChannel'];
    isPackaged?: boolean;
    platform?: NodeJS.Platform;
    forceDevBypass?: boolean;
    feedUrl?: string;
    proxyFeed?: {
      base: string;
      channels: ReadonlySet<UpdateChannel>;
      betaChannel?: 'beta' | 'beta-product';
    };
    manualDownloadUrl?: string;
    updaterSetup?: (u: FakeUpdater) => void;
    extraWindowCount?: number;
    windowless?: boolean;
    prepareForRelaunch?: Parameters<typeof startAutoUpdater>[0]['prepareForRelaunch'];
    prepareForInstall?: Parameters<typeof startAutoUpdater>[0]['prepareForInstall'];
    cancelInstallPreparation?: () => void;
    captureInstallPreparation?: () => () => boolean;
    sweepUpdateSurvivors?: Parameters<typeof startAutoUpdater>[0]['sweepUpdateSurvivors'];
    showCheckNowResult?: Parameters<typeof startAutoUpdater>[0]['showCheckNowResult'];
    reclaimStagedUpdateCache?: Parameters<typeof startAutoUpdater>[0]['reclaimStagedUpdateCache'];
    linuxInstallSupport?: Parameters<typeof startAutoUpdater>[0]['linuxInstallSupport'];
    nativeUpdateRisk?: Parameters<typeof startAutoUpdater>[0]['nativeUpdateRisk'];
    random?: () => number;
    nowAt?: Date;
    stagedInSession?: string;
  },
): {
  rig: TestRig;
  handle: ReturnType<typeof startAutoUpdater>;
} {
  const {
    deviceFile,
    appVersion = '0.3.1',
    buildChannel,
    isPackaged = true,
    platform = 'darwin',
    forceDevBypass,
    feedUrl,
    proxyFeed,
    manualDownloadUrl: configuredManualDownloadUrl,
    updaterSetup,
    extraWindowCount = 0,
    windowless = false,
    prepareForRelaunch,
    prepareForInstall,
    cancelInstallPreparation,
    captureInstallPreparation,
    sweepUpdateSurvivors,
    showCheckNowResult,
    reclaimStagedUpdateCache,
    linuxInstallSupport,
    nativeUpdateRisk,
    random = () => 0,
    nowAt,
    stagedInSession,
    ...stateOverrides
  } = overrides ?? {};
  const primaryCaptured: CapturedSend[] = [];
  let following: ReturnType<typeof followDeviceSettings> | undefined;
  const rig: TestRig = {
    async changeMode(value) {
      following ??= followDeviceSettings(rig.device);
      await (await following).setMode(value);
    },
    device: startCloudUpdateSettings(deviceFile),
    updater: new FakeUpdater(),
    native: new FakeNativeUpdater(),
    ipc: makeFakeIpc(),
    clock: makeFakeClock(),
    captured: primaryCaptured,
    windows: [primaryCaptured],
    state: { ...emptyState(), lastSeenVersion: appVersion, ...stateOverrides },
    failNextPersist: false,
    dispatches: [],
    now: nowAt ?? new Date('2026-04-21T12:00:00.000Z'),
    logger: {
      info: vi.fn(() => {}),
      warn: vi.fn(() => {}),
      error: vi.fn(() => {}),
      debug: vi.fn(() => {}),
    },
  };
  const primaryWindow = makeFakeWindow(primaryCaptured);
  const fanOutTargets: SendTarget[] = [primaryWindow];
  for (let i = 0; i < extraWindowCount; i++) {
    const buf: CapturedSend[] = [];
    rig.windows.push(buf);
    fanOutTargets.push(makeFakeWindow(buf));
  }
  updaterSetup?.(rig.updater as FakeUpdater);
  const handle = startAutoUpdater({
    personalSettings: rig.device.settings,
    updater: rig.updater,
    ipcMain: rig.ipc,
    readState: () => rig.state,
    writeState: (next) => {
      if (rig.failNextPersist) throw new Error('disk full');
      rig.state = next;
    },
    getPrimaryWindow: () => (windowless ? null : primaryWindow),
    getAllWindows: extraWindowCount > 0 ? () => fanOutTargets : undefined,
    getAppVersion: () => appVersion,
    buildChannel,
    isPackaged,
    platform,
    forceDevBypass,
    feedUrl,
    proxyFeed,
    manualDownloadUrl: configuredManualDownloadUrl,
    prepareForRelaunch,
    prepareForInstall,
    cancelInstallPreparation,
    captureInstallPreparation,
    sweepUpdateSurvivors,
    showCheckNowResult,
    reclaimStagedUpdateCache,
    linuxInstallSupport,
    nativeUpdateRisk,
    nativeUpdater: rig.native,
    clock: rig.clock,
    now: () => rig.now,
    random,
    onDispatch: (kind) => {
      rig.dispatches.push(kind);
    },
    logger: rig.logger,
  });
  if (stagedInSession !== undefined) {
    rig.updater.emit('update-downloaded', { version: stagedInSession });
  }
  return { rig, handle };
}

const COMMITTED_LONG_AGO = new Date('2020-01-01T00:00:00.000Z').getTime();
const PROXY_BASE = 'https://openknowledge.ai/updates';

const CLASSIFIED_CODES: readonly string[] = [
  'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
  'ERR_UPDATER_LATEST_VERSION_NOT_FOUND',
  'ERR_UPDATER_INVALID_RELEASE_FEED',
  'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
  'ERR_UPDATER_INVALID_UPDATE_INFO',
  'ERR_UPDATER_NO_FILES_PROVIDED',
  'ERR_UPDATER_NO_CHECKSUM',
  'ERR_UPDATER_INVALID_VERSION',
  'ERR_UPDATER_INVALID_CHANNEL',
  'ERR_UPDATER_ZIP_FILE_NOT_FOUND',
  'ERR_CHECKSUM_MISMATCH',
  'HTTP_ERROR_404',
  'HTTP_ERROR_429',
  'HTTP_ERROR_500',
];

describe('startAutoUpdater — initial configuration (parent §8.10 LOCKED)', () => {
  test('sets autoDownload=false and channel=latest, and on macOS hands nothing to Squirrel at download', () => {
    const { rig } = makeRig();
    expect(rig.updater.autoDownload).toBe(false);
    expect(rig.updater.autoInstallOnAppQuit).toBe(false);
    expect(rig.updater.channel).toBe('latest');
  });

  test('suppressAutoInstallOnQuit disables install-on-quit for self-uninstall', () => {
    const { rig, handle } = makeRig({ platform: 'win32' });
    expect(rig.updater.autoInstallOnAppQuit).toBe(true);
    handle.suppressAutoInstallOnQuit();
    expect(rig.updater.autoInstallOnAppQuit).toBe(false);
  });

  test('Linux carve-out: autoInstallOnAppQuit is OFF on linux', () => {
    const { rig } = makeRig({ platform: 'linux' });
    expect(rig.updater.autoInstallOnAppQuit).toBe(false);
    expect(rig.updater.autoDownload).toBe(false);
  });

  test('win32 keeps install-on-quit (NSIS installs silently, like Squirrel.Mac)', () => {
    const { rig } = makeRig({ platform: 'win32' });
    expect(rig.updater.autoInstallOnAppQuit).toBe(true);
  });

  test('linux: update-downloaded arms the banner but NOT attemptedInstall (no install commit on plain quit)', () => {
    const { rig } = makeRig({ platform: 'linux' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.state.attemptedInstall).toBeNull();
  });

  test('linux: relaunch-now is the install-commit point — it arms attemptedInstall', async () => {
    const { rig } = makeRig({ platform: 'linux' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.state.attemptedInstall).toBe('0.3.2');
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
  });

  test('darwin: update-downloaded still arms attemptedInstall at download time', () => {
    const { rig } = makeRig({ platform: 'darwin' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.attemptedInstall).toBe('0.3.2');
  });

  test('feedUrl opt → updater.setFeedURL(url) called before first check', () => {
    const { rig } = makeRig({ feedUrl: 'http://127.0.0.1:54321' } as Partial<AppState> & {
      feedUrl?: string;
    });
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith('http://127.0.0.1:54321');
  });

  test('feedUrl unset → setFeedURL NOT called (production default path)', () => {
    const { rig } = makeRig();
    expect(rig.updater.setFeedURL).not.toHaveBeenCalled();
  });

  test('forceDevBypass=true flips updater.forceDevUpdateConfig so checkForUpdates hits network', () => {
    const { rig } = makeRig({
      appVersion: '0.3.0',
      isPackaged: false,
      forceDevBypass: true,
    } as Partial<AppState> & {
      appVersion?: string;
      isPackaged?: boolean;
      forceDevBypass?: boolean;
    });
    expect(rig.updater.forceDevUpdateConfig).toBe(true);
  });

  test('forceDevBypass=false (default) leaves forceDevUpdateConfig=false (prod default)', () => {
    const { rig } = makeRig();
    expect(rig.updater.forceDevUpdateConfig).toBe(false);
  });

  test('stable build version → channel=latest, allowPrerelease=false, allowDowngrade=false', () => {
    const { rig } = makeRig({ appVersion: '0.4.0' });
    expect(rig.updater.channel).toBe('latest');
    expect(rig.updater.allowPrerelease).toBe(false);
    expect(rig.updater.allowDowngrade).toBe(false);
  });

  test('prerelease build version → channel=beta, allowPrerelease=true, allowDowngrade=false', () => {
    const { rig } = makeRig({ appVersion: '0.4.0-beta.36' });
    expect(rig.updater.channel).toBe('beta');
    expect(rig.updater.allowPrerelease).toBe(true);
    expect(rig.updater.allowDowngrade).toBe(false);
  });

  test('compiled product channel overrides a mismatched package version', () => {
    const { rig } = makeRig({ appVersion: '0.4.0', buildChannel: 'beta' });
    expect(rig.updater.channel).toBe('beta');
    expect(rig.updater.allowPrerelease).toBe(true);
    expect(rig.updater.allowDowngrade).toBe(false);
  });

  test('Cloud product identity overrides a plain package version and stays on cloud', () => {
    const { rig } = makeRig({ appVersion: '0.77.0', buildChannel: 'cloud' });
    expect(rig.updater.channel).toBe('cloud');
    expect(rig.updater.allowPrerelease).toBe(true);
    expect(rig.updater.allowDowngrade).toBe(false);
  });

  test('channel is build-derived only — no persisted preference is consulted', () => {
    const stable = makeRig({ appVersion: '0.4.0' });
    expect(stable.rig.updater.channel).toBe('latest');
    expect(stable.rig.updater.allowPrerelease).toBe(false);

    const beta = makeRig({ appVersion: '0.4.0-beta.36' });
    expect(beta.rig.updater.channel).toBe('beta');
    expect(beta.rig.updater.allowPrerelease).toBe(true);
  });

  test('proxyFeed: beta build with beta enabled → generic v1-beta feed + version header while keeping beta manifest channel', () => {
    const { rig } = makeRig({
      appVersion: '1.0.0-beta.7',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['beta']) },
    });
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/v1-beta`,
      useMultipleRangeRequest: false,
    });
    expect(rig.updater.channel).toBe('beta');
    expect(rig.updater.requestHeaders).toEqual({
      'openknowledge-from-version': '1.0.0-beta.7',
    });
  });

  test('separate Beta uses the v1-beta-product feed and beta-product manifest without enabling downgrades', () => {
    const { rig } = makeRig({
      appVersion: '1.0.0-beta.6',
      updaterSetup: (updater) => {
        let channel: string | null = null;
        Object.defineProperty(updater, 'channel', {
          get: () => channel,
          set: (value: string) => {
            channel = value;
            updater.allowDowngrade = true;
          },
        });
      },
      proxyFeed: { base: PROXY_BASE, channels: new Set(['beta']), betaChannel: 'beta-product' },
    });
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/v1-beta-product`,
      useMultipleRangeRequest: false,
    });
    expect(rig.updater.requestHeaders).toEqual({
      'openknowledge-from-version': '1.0.0-beta.6',
    });
    expect(rig.updater.channel).toBe('beta-product');
    expect(rig.updater.allowPrerelease).toBe(true);
    expect(rig.updater.allowDowngrade).toBe(false);
  });

  test.each([
    {
      variantKey: 'stable' as const,
      appVersion: '0.89.18',
      expectedFeedSlug: 'stable',
      expectedManifestChannel: 'latest',
    },
    {
      variantKey: 'legacy-beta' as const,
      appVersion: '0.89.18-beta.0',
      expectedFeedSlug: 'beta',
      expectedManifestChannel: 'beta',
    },
    {
      variantKey: 'beta' as const,
      appVersion: '0.89.18-beta.0',
      expectedFeedSlug: 'beta-product',
      expectedManifestChannel: 'beta-product',
    },
    {
      variantKey: 'stable' as const,
      appVersion: '1.0.0',
      expectedFeedSlug: 'v1-stable',
      expectedManifestChannel: 'latest',
    },
    {
      variantKey: 'legacy-beta' as const,
      appVersion: '1.0.0-beta.0',
      expectedFeedSlug: 'v1-beta',
      expectedManifestChannel: 'beta',
    },
    {
      variantKey: 'beta' as const,
      appVersion: '1.0.0-beta.0',
      expectedFeedSlug: 'v1-beta-product',
      expectedManifestChannel: 'beta-product',
    },
  ])(
    'proxyFeedForVariant: $variantKey at $appVersion polls /updates/$expectedFeedSlug while keeping updater.channel=$expectedManifestChannel',
    ({ variantKey, appVersion, expectedFeedSlug, expectedManifestChannel }) => {
      const variant = DESKTOP_VARIANTS[variantKey];
      const { rig } = makeRig({
        appVersion,
        buildChannel: variant.updateChannel,
        proxyFeed: proxyFeedForVariant(variant, PROXY_BASE),
      });
      expect(rig.updater.setFeedURL).toHaveBeenCalledWith({
        provider: 'generic',
        url: `${PROXY_BASE}/${expectedFeedSlug}`,
        useMultipleRangeRequest: false,
      });
      expect(rig.updater.requestHeaders).toEqual({
        'openknowledge-from-version': appVersion,
      });
      expect(rig.updater.channel).toBe(expectedManifestChannel);
      expect(rig.updater.channel).toBe(variant.feedChannel);
    },
  );

  test('proxyFeed: Cloud product is never proxy-routed and stays on GitHub releases', () => {
    const { rig } = makeRig({
      appVersion: '0.77.0-cloud.2',
      buildChannel: 'cloud',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['cloud']) },
    });
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
      channel: 'cloud',
    });
    expect(rig.updater.requestHeaders).toBeNull();
  });

  test('GitHub feed reads Cloud updates from the public open-knowledge releases', () => {
    const { rig } = makeRig({
      appVersion: '0.77.0-cloud.2',
      buildChannel: 'cloud',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest', 'beta']) },
    });
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
      channel: 'cloud',
    });
    expect(rig.updater.requestHeaders).toBeNull();
  });

  test('Cloud release notices link the release on the public releases page', () => {
    const { rig } = makeRig({
      appVersion: '0.77.1-cloud.3',
      lastSeenVersion: '0.77.1-cloud.2',
      buildChannel: 'cloud',
    });
    expect(rig.captured.find((event) => event.channel === 'ok:update:whats-new')?.payload).toEqual({
      version: '0.77.1-cloud.3',
      releaseUrl: 'https://github.com/inkeep/openknowledge/releases/tag/v0.77.1-cloud.3',
    });
  });

  test('dev feed override takes precedence over the GitHub feed', () => {
    const { rig } = makeRig({
      appVersion: '0.77.0-cloud.2',
      buildChannel: 'cloud',
      feedUrl: 'http://127.0.0.1:54321',
    });
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith('http://127.0.0.1:54321');
  });

  test('an unpackaged Cloud run sets no feed, so the dev update config supplies it', () => {
    const { rig } = makeRig({
      appVersion: '0.77.0-cloud.2',
      buildChannel: 'cloud',
      isPackaged: false,
      forceDevBypass: true,
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest', 'beta']) },
    });
    expect(rig.updater.forceDevUpdateConfig).toBe(true);
    expect(rig.updater.setFeedURL).not.toHaveBeenCalled();
  });

  test('a Cloud check whose releases feed lists no Cloud prerelease says it cannot tell instead of reporting the build current', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.77.0-cloud.2',
      buildChannel: 'cloud',
      showCheckNowResult,
    });
    await Promise.resolve();
    const error = Object.assign(new Error('No published versions on GitHub'), {
      code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
    });
    rig.updater.checkForUpdates.mockImplementation(() => rejectAfterErrorEvent(rig.updater, error));
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'release-not-listed',
      currentVersion: '0.77.0-cloud.2',
    });
  });

  test('proxyFeed: stable build maps the latest channel to the proxy /v1-stable path while keeping latest manifest channel', () => {
    const { rig } = makeRig({
      appVersion: '1.0.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/v1-stable`,
      useMultipleRangeRequest: false,
    });
    expect(rig.updater.channel).toBe('latest');
    expect(rig.updater.requestHeaders).toEqual({
      'openknowledge-from-version': '1.0.0',
    });
  });

  test('proxyFeed: an accepted offer fetches its artifact with the asking version', () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });
    rig.updater.emit('update-available', { version: '0.5.0' });
    expect(rig.updater.downloadUpdate).toHaveBeenCalled();
    expect(rig.updater.requestHeaders).toEqual({ 'openknowledge-from-version': '0.4.0' });
  });

  test('proxyFeed off: an accepted offer leaves GitHub-bound headers untouched', () => {
    const { rig } = makeRig({ appVersion: '0.4.0' });
    rig.updater.emit('update-available', { version: '0.5.0' });
    expect(rig.updater.downloadUpdate).toHaveBeenCalled();
    expect(rig.updater.requestHeaders).toBeNull();
  });

  test('proxyFeed: default-off — channel not in the set leaves the GitHub default', () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['beta']) },
    });
    expect(rig.updater.setFeedURL).not.toHaveBeenCalled();
    expect(rig.updater.requestHeaders).toBeNull();
  });

  test('proxyFeed: a dev feedUrl override takes precedence over the proxy', () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      feedUrl: 'http://127.0.0.1:54321',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith('http://127.0.0.1:54321');
    expect(rig.updater.requestHeaders).toBeNull();
  });

  test('proxyFeed: a stable proxy-class first-check failure retries once on GitHub', async () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      updaterSetup: (u) => {
        let firstCall = true;
        u.checkForUpdates = vi.fn(() => {
          if (firstCall) {
            firstCall = false;
            return Promise.reject(
              Object.assign(new Error('proxy unavailable'), { code: 'HTTP_ERROR_503' }),
            );
          }
          return Promise.resolve(undefined);
        });
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rig.updater.setFeedURL).toHaveBeenCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
    });
    expect(rig.updater.requestHeaders).toBeNull();
    expect(rig.clock.setTimeout).toHaveBeenCalledTimes(3);
    expect(
      rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_DEADLINE_MS),
    ).toHaveLength(2);
    expect(rig.clock.setTimeout).toHaveBeenCalledWith(
      expect.any(Function),
      UPDATE_CHECK_DEADLINE_MS,
    );
    expect(rig.clock.setTimeout).toHaveBeenCalledWith(
      expect.any(Function),
      UPDATE_CHECK_INTERVAL_MS,
    );
  });

  test('proxyFeed: a stable proxy-class error event retries once on GitHub', async () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });
    expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/stable`,
      useMultipleRangeRequest: false,
    });
    expect(rig.updater.requestHeaders).not.toBeNull();

    rig.updater.emit('error', Object.assign(new Error('proxy 503'), { code: 'HTTP_ERROR_503' }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rig.updater.setFeedURL).toHaveBeenCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
    });
    expect(rig.updater.requestHeaders).toBeNull();
  });

  test('proxyFeed: a stable check gets only one GitHub retry after repeated proxy errors', async () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });
    rig.updater.emit('error', Object.assign(new Error('proxy 503'), { code: 'HTTP_ERROR_503' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const callsAfterFallback = rig.updater.setFeedURL.mock.calls.length;
    expect(callsAfterFallback).toBe(2);

    rig.updater.emit('error', Object.assign(new Error('still broken'), { code: 'HTTP_ERROR_503' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rig.updater.setFeedURL.mock.calls.length).toBe(callsAfterFallback);
  });

  test('proxyFeed: a throw from the fallback setFeedURL is contained (no re-check)', async () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      updaterSetup: (u) => {
        const original = u.setFeedURL;
        u.setFeedURL = vi.fn((arg) => {
          if (typeof arg === 'object' && arg?.provider === 'github') {
            throw new Error('setFeedURL boom');
          }
          return original(arg);
        });
      },
    });
    const checksBeforeError = rig.updater.checkForUpdates.mock.calls.length;
    rig.updater.emit('error', Object.assign(new Error('proxy 503'), { code: 'HTTP_ERROR_503' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rig.updater.checkForUpdates.mock.calls.length).toBe(checksBeforeError);
    expect(rig.logger.error).toHaveBeenCalled();
  });

  test('proxyFeed: a stable transport error keeps the proxy feed and request headers', async () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });

    rig.updater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rig.updater.setFeedURL).not.toHaveBeenCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
    });
    expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/stable`,
      useMultipleRangeRequest: false,
    });
    expect(rig.updater.requestHeaders).toEqual({
      'openknowledge-from-version': '0.4.0',
    });
  });

  test('proxyFeed: the next periodic check restores the stable proxy after a GitHub retry', async () => {
    const code = 'HTTP_ERROR_503';
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });
    await Promise.resolve();
    await Promise.resolve();
    rig.updater.emit('error', Object.assign(new Error('proxy unavailable'), { code }));
    await Promise.resolve();
    expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
    });

    const checkObservations: Array<{
      feed: unknown;
      requestHeaders: OutgoingHttpHeaders | null;
    }> = [];
    rig.updater.setFeedURL.mockClear();
    rig.updater.checkForUpdates = vi.fn(() => {
      checkObservations.push({
        feed: rig.updater.setFeedURL.mock.calls.at(-1)?.[0],
        requestHeaders: rig.updater.requestHeaders,
      });
      return Promise.resolve(undefined);
    });
    fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);

    expect(checkObservations).toEqual([
      {
        feed: { provider: 'generic', url: `${PROXY_BASE}/stable`, useMultipleRangeRequest: false },
        requestHeaders: {
          'openknowledge-from-version': '0.4.0',
        },
      },
    ]);
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    rig.updater.emit('error', Object.assign(new Error('proxy unavailable again'), { code }));
    expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
    });
    expect(
      rig.updater.setFeedURL.mock.calls.filter(
        ([feed]) => typeof feed === 'object' && feed.provider === 'github',
      ).length,
    ).toBe(1);
  });

  test('proxyFeed: a beta proxy-class error never falls back to GitHub', async () => {
    const { rig } = makeRig({
      appVersion: '0.4.0-beta.7',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['beta']) },
    });

    rig.updater.emit(
      'error',
      Object.assign(new Error('proxy unavailable'), { code: 'HTTP_ERROR_503' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rig.updater.setFeedURL).not.toHaveBeenCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
    });
    expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/beta`,
      useMultipleRangeRequest: false,
    });
    expect(rig.updater.requestHeaders).toEqual({
      'openknowledge-from-version': '0.4.0-beta.7',
    });
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'proxy-feed fallback skipped for beta build (beta has no GitHub fallback by design)',
      { cause: 'HTTP_ERROR_503' },
    );
  });

  test('proxyFeed: beta recovers from offline and a later menu check reports the newer beta', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig, handle } = makeRig({
      appVersion: '0.68.0-beta.2',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['beta']) },
      showCheckNowResult,
    });

    rig.updater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rig.updater.setFeedURL).not.toHaveBeenCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
    });
    expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/beta`,
      useMultipleRangeRequest: false,
    });

    rig.updater.checkForUpdates.mockImplementation(() => {
      const feed = rig.updater.setFeedURL.mock.calls.at(-1)?.[0];
      if (typeof feed === 'object' && feed.provider === 'generic') {
        rig.updater.emit('update-available', { version: '0.68.13-beta.5' });
        return Promise.resolve(undefined);
      }
      if (typeof feed === 'object' && feed.provider === 'github') {
        return Promise.reject(
          Object.assign(new Error('channel file missing'), {
            code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
          }),
        );
      }
      return Promise.reject(new Error('unexpected updater feed'));
    });
    await handle.checkForUpdatesNow();

    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'available',
      currentVersion: '0.68.0-beta.2',
      latestVersion: '0.68.13-beta.5',
      download: 'background',
    });
  });

  test('proxyFeed: beta channel-file failure skips fallback once for an error event and rejection', async () => {
    const error = Object.assign(new Error('channel file missing'), {
      code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
    });
    const { rig } = makeRig({
      appVersion: '0.4.0-beta.7',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['beta']) },
      updaterSetup: (updater) => {
        updater.checkForUpdates = vi.fn(() => rejectAfterErrorEvent(updater, error));
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rig.updater.setFeedURL).not.toHaveBeenCalledWith({
      provider: 'github',
      owner: 'inkeep',
      repo: 'openknowledge',
    });
    expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/beta`,
      useMultipleRangeRequest: false,
    });
    expect(rig.updater.requestHeaders).toEqual({
      'openknowledge-from-version': '0.4.0-beta.7',
    });
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(
      rig.logger.warn.mock.calls.filter(
        ([message]) =>
          message ===
          'proxy-feed fallback skipped for beta build (beta has no GitHub fallback by design)',
      ),
    ).toEqual([
      [
        'proxy-feed fallback skipped for beta build (beta has no GitHub fallback by design)',
        { cause: error.code },
      ],
    ]);
  });

  test('proxyFeed: a repeat menu click while the menu check is pending re-acknowledges without a second request', async () => {
    const check = new Promise<undefined>(() => {});
    const { rig, handle } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      updaterSetup: (updater) => {
        updater.checkForUpdates = vi.fn(() => check);
      },
    });
    const headers = rig.updater.requestHeaders;

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    await expect(handle.checkForUpdatesNow()).resolves.toBeUndefined();

    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
    expect(rig.updater.requestHeaders).toBe(headers);
    expect(manualCheckPhases(rig)).toEqual(['started', 'started']);
    expect(rig.dispatches).toContain('check-now-already-pending');
  });

  test('proxyFeed: one menu click reuses the pending launch check promise', () => {
    const check = new Promise<undefined>(() => {});
    const { rig, handle } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      updaterSetup: (updater) => {
        updater.checkForUpdates = vi.fn(() => check);
      },
    });
    const headers = rig.updater.requestHeaders;

    expect(handle.checkForUpdatesNow()).toBe(check);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
    expect(rig.updater.requestHeaders).toBe(headers);
    expect(manualCheckPhases(rig)).toEqual(['started']);
    expect(rig.logger.info).toHaveBeenCalledWith(
      'check already in flight, reusing the pending promise',
      {
        ageMs: 0,
        timedOut: false,
        menuCheckPending: true,
        fallbackRetryPending: false,
        usingProxyFeed: true,
        proxyFallbackTried: false,
      },
    );
  });

  test('proxyFeed: an overlapping check warns only after its deadline fires', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
      updaterSetup: (updater) => {
        updater.checkForUpdates = vi.fn(() => new Promise<undefined>(() => {}));
      },
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(rig.logger.info).toHaveBeenCalledWith(
      'check already in flight, reusing the pending promise',
      {
        ageMs: 0,
        timedOut: false,
        menuCheckPending: true,
        fallbackRetryPending: false,
        usingProxyFeed: true,
        proxyFallbackTried: false,
      },
    );
    rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS - 1);
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(manualCheckPhases(rig)).toEqual(['started', 'started']);
    expect(rig.dispatches).toContain('check-now-already-pending');
    expect(showCheckNowResult).not.toHaveBeenCalled();
    expect(
      rig.logger.info.mock.calls.filter(
        ([message]) => message === 'check already in flight, reusing the pending promise',
      ),
    ).toHaveLength(1);
    expect(rig.logger.warn).not.toHaveBeenCalledWith(
      'check already in flight, reusing the pending promise',
      expect.anything(),
    );
    rig.now = new Date(rig.now.getTime() + 1);
    fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
    expect(showCheckNowResult).not.toHaveBeenCalled();
    expect(manualCheckPhases(rig)).toEqual(['started', 'started']);
    expect(rig.logger.warn).toHaveBeenCalledWith('update check exceeded its deadline', {
      ms: UPDATE_CHECK_DEADLINE_MS,
      ageMs: UPDATE_CHECK_DEADLINE_MS,
      menuCheckPending: true,
      fallbackRetryPending: false,
      usingProxyFeed: true,
      proxyFallbackTried: false,
    });
    rig.now = new Date(rig.now.getTime() + MANUAL_CHECK_WATCHDOG_MS - UPDATE_CHECK_DEADLINE_MS);
    fireTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS);
    expect(showCheckNowResult).toHaveBeenCalledExactlyOnceWith({
      kind: 'error',
      message: MANUAL_CHECK_TIMED_OUT_MESSAGE,
    });
    expect(rig.dispatches).toContain('check-now-watchdog-fired');
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'check-now did not settle within the watchdog window',
      { ms: MANUAL_CHECK_WATCHDOG_MS },
    );
    expect(manualCheckPhases(rig)).toEqual(['started', 'started', 'settled']);
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(showCheckNowResult).toHaveBeenCalledTimes(2);
    expect(showCheckNowResult).toHaveBeenLastCalledWith({
      kind: 'error',
      message: UPDATE_CHECK_WEDGED_MESSAGE,
    });
    expect(manualCheckPhases(rig)).toEqual(['started', 'started', 'settled', 'started', 'settled']);
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'check already in flight, reusing the pending promise',
      {
        ageMs: MANUAL_CHECK_WATCHDOG_MS,
        timedOut: true,
        menuCheckPending: true,
        fallbackRetryPending: false,
        usingProxyFeed: true,
        proxyFallbackTried: false,
      },
    );
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
  });

  test.each(['resolve', 'reject'])(
    'proxyFeed: periodic checks wait for the GitHub retry to %s before restoring the proxy',
    async (settlement) => {
      const initialCheck = Promise.withResolvers<undefined>();
      const retry = Promise.withResolvers<undefined>();
      const error = Object.assign(new Error('proxy unavailable'), { code: 'HTTP_ERROR_503' });
      const { rig } = makeRig({
        appVersion: '0.4.0',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        updaterSetup: (updater) => {
          updater.checkForUpdates = vi
            .fn(() => retry.promise)
            .mockImplementationOnce(() => initialCheck.promise);
        },
      });

      rig.updater.emit('error', error);
      initialCheck.reject(error);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
        provider: 'github',
        owner: 'inkeep',
        repo: 'openknowledge',
      });

      fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      rig.updater.emit('error', error);
      expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(2);
      expect(rig.updater.requestHeaders).toBeNull();
      expect(rig.logger.warn).not.toHaveBeenCalledWith(
        'proxy check failed, not fallback-eligible, staying on proxy',
        expect.anything(),
      );

      if (settlement === 'resolve') retry.resolve(undefined);
      else retry.reject(error);
      await new Promise((resolve) => setTimeout(resolve, 0));
      rig.updater.checkForUpdates.mockResolvedValue(undefined);
      fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
      expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(3);
      expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(3);
      expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
        provider: 'generic',
        url: `${PROXY_BASE}/stable`,
        useMultipleRangeRequest: false,
      });
      expect(rig.updater.requestHeaders).toEqual({
        'openknowledge-from-version': '0.4.0',
      });
    },
  );

  test('proxyFeed: a synchronous proxy-restore failure rejects without stopping periodic checks', async () => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    rig.updater.emit(
      'error',
      Object.assign(new Error('proxy unavailable'), { code: 'HTTP_ERROR_503' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const error = new Error('proxy restore failed');
    rig.updater.setFeedURL.mockImplementationOnce(() => {
      throw error;
    });
    const checksBeforeRestore = rig.updater.checkForUpdates.mock.calls.length;
    const timersBeforeRestore = rig.clock.setTimeout.mock.calls.length;

    expect(() => fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).not.toThrow();
    expect(rig.clock.setTimeout).toHaveBeenCalledTimes(timersBeforeRestore + 1);
    expect(rig.clock.lastCallback).not.toBeNull();
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(checksBeforeRestore);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rig.logger.debug).toHaveBeenCalledWith('checkForUpdates rejected', { err: error });

    fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(checksBeforeRestore + 1);
    expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'generic',
      url: `${PROXY_BASE}/stable`,
      useMultipleRangeRequest: false,
    });
  });

  test.each([
    {
      error: Object.assign(new Error('artifact missing'), { code: 'HTTP_ERROR_404' }),
      level: 'warn',
    },
    {
      error: Object.assign(new Error('rate limited'), { code: 'HTTP_ERROR_429' }),
      level: 'warn',
    },
    { error: new Error('net::ERR_INTERNET_DISCONNECTED'), level: 'debug' },
  ])('proxyFeed: ineligible $error is logged once at $level', async ({ error, level }) => {
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
    });
    await Promise.resolve();
    rig.updater.checkForUpdates.mockImplementation(() => rejectAfterErrorEvent(rig.updater, error));
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const log = level === 'warn' ? rig.logger.warn : rig.logger.debug;
    expect(
      log.mock.calls.filter(
        ([message]) => message === 'proxy check failed, not fallback-eligible, staying on proxy',
      ),
    ).toEqual([
      [
        'proxy check failed, not fallback-eligible, staying on proxy',
        { code: 'code' in error ? error.code : undefined, err: error },
      ],
    ]);
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      log.mock.calls.filter(
        ([message]) => message === 'proxy check failed, not fallback-eligible, staying on proxy',
      ),
    ).toHaveLength(2);
  });
});

describe('staging age — how long the update sat before the install was requested', () => {
  test('records the staged-at moment when a version is armed', () => {
    const { rig } = makeRig({ platform: 'darwin' });
    rig.now = new Date('2026-04-21T12:00:00.000Z');
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.versionPendingInstallStagedAt).toBe(Date.parse('2026-04-21T12:00:00.000Z'));
  });

  test('relaunch-now records the staging age and logs it', async () => {
    const { rig } = makeRig({ platform: 'darwin' });
    rig.now = new Date('2026-04-21T12:00:00.000Z');
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.now = new Date('2026-04-21T12:00:02.060Z');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.state.attemptedInstallStagingAgeMs).toBe(2060);
    expect(rig.logger.info).toHaveBeenCalledWith(
      'relaunch-now invoked — calling autoUpdater.quitAndInstall',
      expect.objectContaining({ stagingAgeMs: 2060 }),
    );
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.versionPendingInstallStagedAt).toBe(Date.parse('2026-04-21T12:00:00.000Z'));
  });

  test('reports null rather than zero when the clock moved backwards while staged', async () => {
    const { rig } = makeRig({ platform: 'darwin' });
    rig.now = new Date('2026-04-21T12:00:00.000Z');
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.now = new Date('2026-04-21T11:59:57.000Z');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.state.attemptedInstallStagingAgeMs).toBeNull();
  });

  test('the boot-time failure notice reports the age persisted before the quit', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.16.0-beta.1',
      attemptedInstallStagingAgeMs: 2060,
    });
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'attempted install did not take — surfacing failure notice',
      expect.objectContaining({ stagingAgeMs: 2060 }),
    );
  });

  test('reports null rather than zero when no relaunch click preceded the failure', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.16.0-beta.1',
    });
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'attempted install did not take — surfacing failure notice',
      expect.objectContaining({ stagingAgeMs: null }),
    );
  });

  test('a newly armed version does not inherit an earlier version staging age', async () => {
    const { rig: session, handle } = makeRig({ platform: 'win32' });
    session.now = new Date('2026-04-21T12:00:00.000Z');
    session.updater.emit('update-downloaded', { version: '0.3.2' });
    session.now = new Date('2026-04-21T12:00:02.060Z');
    await session.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(session.state.attemptedInstallStagingAgeMs).toBe(2060);

    session.now = new Date('2026-04-21T13:00:00.000Z');
    session.updater.emit('update-downloaded', { version: '0.3.3' });
    handle.recordInstallHandoffOnQuit();
    expect(session.state.attemptedInstall).toBe('0.3.3');

    const { rig: nextBoot } = makeRig({ ...session.state });
    expect(nextBoot.logger.warn).toHaveBeenCalledWith(
      'attempted install did not take — surfacing failure notice',
      expect.objectContaining({ attempted: '0.3.3', stagingAgeMs: null }),
    );
  });

  test('a reconciled successful install leaves no staging age behind', () => {
    const { rig } = makeRig({
      appVersion: '0.3.1',
      attemptedInstall: '0.3.1',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      attemptedInstallStagingAgeMs: 2060,
    });
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.attemptedInstallStagingAgeMs).toBeNull();
  });
});

describe('cross-channel veto on update-available', () => {
  test('beta build offered a stable version → veto records the check as successful (mirrors update-not-available)', () => {
    const priorCheckAt = '2026-05-01T00:00:00.000Z';
    const { rig } = makeRig({
      appVersion: '0.5.0-beta.5',
      lastSuccessfulCheckAt: priorCheckAt,
    });
    rig.updater.emit('update-available', { version: '0.5.0' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());
    expect(rig.dispatches).toContain('cross-channel-blocked' as DispatchKind);
    expect(rig.dispatches).toContain('check-success' as DispatchKind);
  });

  test('stable build offered a beta version → veto records the check as successful (mirrors update-not-available)', () => {
    const priorCheckAt = '2026-05-01T00:00:00.000Z';
    const { rig } = makeRig({
      appVersion: '0.5.0',
      lastSuccessfulCheckAt: priorCheckAt,
    });
    rig.updater.emit('update-available', { version: '0.6.0-beta.0' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());
    expect(rig.dispatches).toContain('cross-channel-blocked' as DispatchKind);
    expect(rig.dispatches).toContain('check-success' as DispatchKind);
  });

  test.each([
    ['0.77.0-cloud.2', '0.77.0', 'cloud rejects Stable'],
    ['0.77.0-cloud.2', '0.77.0-beta.9', 'cloud rejects Beta'],
    ['0.77.0-beta.9', '0.77.0-cloud.2', 'Beta rejects Cloud'],
    ['0.77.0', '0.77.0-cloud.2', 'Stable rejects Cloud'],
  ])('%s offered %s: %s', (appVersion, offeredVersion) => {
    const { rig } = makeRig({ appVersion });
    rig.updater.emit('update-available', { version: offeredVersion });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('cross-channel-blocked' as DispatchKind);
  });

  test('beta receiving stable-only offers for 8 days does NOT fire stuck-hint on a transient error', () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const { rig } = makeRig({
      appVersion: '0.5.0-beta.5',
      lastSuccessfulCheckAt: eightDaysAgo,
      stuckHintShown: false,
    });
    rig.now = new Date();
    rig.updater.emit('update-available', { version: '0.5.0' });
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());
    expect(rig.state.stuckHintShown).toBe(false);

    rig.updater.emit('error', new Error('transient network'));
    const hint = rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint');
    expect(hint).toHaveLength(0);
    expect(rig.state.stuckHintShown).toBe(false);
  });

  test('beta-to-beta same-channel offer → downloadUpdate called + markCheckSucceeded runs', () => {
    const { rig } = makeRig({ appVersion: '0.5.0-beta.5' });
    rig.updater.emit('update-available', { version: '0.5.0-beta.6' });
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());
    expect(rig.dispatches).not.toContain('cross-channel-blocked' as DispatchKind);
  });

  test('cloud-to-cloud same-channel offer downloads normally', () => {
    const { rig } = makeRig({ appVersion: '0.77.0-cloud.2' });
    rig.updater.emit('update-available', { version: '0.77.0-cloud.3' });
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(rig.dispatches).not.toContain('cross-channel-blocked' as DispatchKind);
  });

  test('stable-to-stable same-channel offer → downloadUpdate called + markCheckSucceeded runs', () => {
    const { rig } = makeRig({ appVersion: '0.3.1' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());
  });

  test('menu-driven check: cross-channel offer remaps to not-available + does not download', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ appVersion: '0.5.0-beta.5', showCheckNowResult });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.5.0' });
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'not-available',
      currentVersion: '0.5.0-beta.5',
    });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  test('empty version is treated as a veto (no download, check still recorded as successful)', () => {
    const priorCheckAt = '2026-05-01T00:00:00.000Z';
    const { rig } = makeRig({ appVersion: '0.3.1', lastSuccessfulCheckAt: priorCheckAt });
    rig.updater.emit('update-available', {});
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('cross-channel-blocked' as DispatchKind);
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());
  });
});

describe('schemaVersion boot-incompatibility check (US-007 AC5)', () => {
  test('persisted schemaVersion > MAX_SUPPORTED → incompatible diagnostic', () => {
    const persisted = { ...emptyState(), schemaVersion: 999 };
    const result = evaluateSchemaCompatibility(persisted, MAX_SUPPORTED_SCHEMA_VERSION, '0.4.0');
    expect(result.status).toBe('incompatible');
    if (result.status === 'incompatible') {
      expect(result.diagnostic).toEqual({
        currentBuild: '0.4.0',
        persistedSchemaVersion: 999,
        maxSupported: MAX_SUPPORTED_SCHEMA_VERSION,
      });
    }
  });

  test('persisted schemaVersion === MAX_SUPPORTED → ok (today is the no-op path)', () => {
    const persisted = { ...emptyState(), schemaVersion: MAX_SUPPORTED_SCHEMA_VERSION };
    const result = evaluateSchemaCompatibility(persisted, MAX_SUPPORTED_SCHEMA_VERSION, '0.4.0');
    expect(result.status).toBe('ok');
  });

  test('persisted schemaVersion === MAX_SUPPORTED + 1 → incompatible at the boundary', () => {
    const persisted = { ...emptyState(), schemaVersion: MAX_SUPPORTED_SCHEMA_VERSION + 1 };
    const result = evaluateSchemaCompatibility(persisted, MAX_SUPPORTED_SCHEMA_VERSION, '0.4.0');
    expect(result.status).toBe('incompatible');
  });
});

describe('persist-before-emit ordering (Finding #2)', () => {
  test('update-downloaded: writeState failure → NO Toast A dispatch', () => {
    const { rig, handle } = makeRig();
    handle.destroy();

    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    const state: AppState = emptyState();
    const dispatches: DispatchKind[] = [];
    const logger = {
      info: vi.fn(() => {}),
      warn: vi.fn(() => {}),
      error: vi.fn(() => {}),
      debug: vi.fn(() => {}),
    };
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      onDispatch: (k) => dispatches.push(k),
      logger,
    });

    updater.emit('update-downloaded', { version: '0.3.2' });
    expect(captured.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(0);
    expect(dispatches).not.toContain('update-downloaded-toast-a' as DispatchKind);
    expect(state.versionPendingInstall).toBeNull();
    expect(logger.error).toHaveBeenCalled();
    expect(state.versionPendingInstall).toBeNull();
    void rig;
  });

  test('stuck-hint: writeState failure → NO Toast C dispatch', () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    const state: AppState = { ...emptyState(), lastSuccessfulCheckAt: eightDaysAgo };
    const dispatches: DispatchKind[] = [];
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      onDispatch: (k) => dispatches.push(k),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });

    updater.emit('error', new Error('network'));
    expect(captured.filter((c) => c.channel === 'ok:update:stuck-hint')).toHaveLength(0);
    expect(dispatches).not.toContain('stuck-hint-toast-c' as DispatchKind);
    expect(state.stuckHintShown).toBe(false);
  });
});

describe('event subscription surface (AC2)', () => {
  test('registers listeners for the six AC2 events', () => {
    const { rig } = makeRig();
    expect(rig.updater.listenerCount('checking-for-update')).toBe(1);
    expect(rig.updater.listenerCount('update-available')).toBe(2);
    expect(rig.updater.listenerCount('update-not-available')).toBe(1);
    expect(rig.updater.listenerCount('download-progress')).toBe(1);
    expect(rig.updater.listenerCount('update-downloaded')).toBe(1);
    expect(rig.updater.listenerCount('error')).toBe(1);
  });

  test('does NOT subscribe to login / update-cancelled / appimage-filename-updated', () => {
    const { rig } = makeRig();
    expect(rig.updater.listenerCount('login')).toBe(0);
    expect(rig.updater.listenerCount('update-cancelled')).toBe(0);
    expect(rig.updater.listenerCount('appimage-filename-updated')).toBe(0);
  });
});

describe('update-downloaded → Toast A (AC6)', () => {
  test('first dispatch for a new version fires ok:update:downloaded + records versionPendingInstall', () => {
    const { rig } = makeRig();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    const toastA = rig.captured.filter((c) => c.channel === 'ok:update:downloaded');
    expect(toastA).toHaveLength(1);
    expect(toastA[0]?.payload).toEqual({ version: '0.3.2' });
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.dispatches).toContain('update-downloaded-toast-a' as DispatchKind);
  });

  test('re-firing with the SAME version is deduped — no second dispatch', () => {
    const { rig } = makeRig();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    const toastA = rig.captured.filter((c) => c.channel === 'ok:update:downloaded');
    expect(toastA).toHaveLength(1);
    expect(rig.dispatches).toContain('update-downloaded-deduped' as DispatchKind);
  });

  test('re-firing with a NEWER version dispatches a new Toast A and updates state', () => {
    const { rig } = makeRig();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    const toastA = rig.captured.filter((c) => c.channel === 'ok:update:downloaded');
    expect(toastA).toHaveLength(2);
    expect(toastA[1]?.payload).toEqual({ version: '0.3.3' });
    expect(rig.state.versionPendingInstall).toBe('0.3.3');
  });

  test('empty-version payload is skipped defensively (no dispatch, no state write)', () => {
    const { rig } = makeRig();
    rig.updater.emit('update-downloaded', {});
    const toastA = rig.captured.filter((c) => c.channel === 'ok:update:downloaded');
    expect(toastA).toHaveLength(0);
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.dispatches).toContain('update-downloaded-empty-version' as DispatchKind);
  });
});

describe('error routing (AC3, D5)', () => {
  test.each(CLASSIFIED_CODES)('classified err.code %s → bracket log, no IPC dispatch', (code) => {
    const { rig } = makeRig();
    const err = Object.assign(new Error(`failure ${code}`), { code });
    rig.updater.emit('error', err);
    expect(rig.captured.some((c) => c.channel.startsWith('ok:update:error'))).toBe(false);
    const isClassified = code.startsWith('ERR_UPDATER_') || code.startsWith('HTTP_ERROR_');
    expect(
      rig.dispatches.includes(
        (isClassified ? 'error-classified' : 'error-unclassified') as DispatchKind,
      ),
    ).toBe(true);
  });

  test('bare Error (no .code) → unclassified log + no dispatch', () => {
    const { rig } = makeRig();
    const err = new Error('signature mismatch from Squirrel.Mac');
    rig.updater.emit('error', err);
    expect(rig.captured).toHaveLength(0);
    expect(rig.dispatches).toContain('error-unclassified' as DispatchKind);
    expect(rig.logger.error).toHaveBeenCalled();
  });

  test('error with non-matching .code prefix → unclassified branch', () => {
    const { rig } = makeRig();
    const err = Object.assign(new Error('oops'), { code: 'EPERM' });
    rig.updater.emit('error', err);
    expect(rig.dispatches).toContain('error-unclassified' as DispatchKind);
  });

  test('isClassifiedUpdaterError narrows the type correctly', () => {
    expect(isClassifiedUpdaterError(new Error('bare'))).toBe(false);
    expect(isClassifiedUpdaterError(Object.assign(new Error('x'), { code: 'ERR_UPDATER_X' }))).toBe(
      true,
    );
    expect(
      isClassifiedUpdaterError(Object.assign(new Error('x'), { code: 'HTTP_ERROR_500' })),
    ).toBe(true);
    expect(
      isClassifiedUpdaterError(Object.assign(new Error('x'), { code: 'SOMETHING_ELSE' })),
    ).toBe(false);
    expect(isClassifiedUpdaterError(null)).toBe(false);
    expect(isClassifiedUpdaterError('string')).toBe(false);
  });

  test.each([
    ...[
      'HTTP_ERROR_500',
      'HTTP_ERROR_503',
      'HTTP_ERROR_599',
      'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
      'ERR_UPDATER_INVALID_UPDATE_INFO',
      'ERR_UPDATER_INVALID_VERSION',
    ].map((code) => ({ label: code, err: Object.assign(new Error('proxy failure'), { code }) })),
    {
      label: 'HTTP_ERROR_503 with a transport message',
      err: Object.assign(new Error('net::ERR_CONNECTION_RESET'), { code: 'HTTP_ERROR_503' }),
    },
  ])('shouldFallBackFromProxy accepts proxy-class error $label', ({ err }) => {
    expect(shouldFallBackFromProxy(err)).toBe(true);
  });

  test.each([
    new Error('net::ERR_INTERNET_DISCONNECTED'),
    new Error('request failed: net::ERR_CONNECTION_RESET'),
    new Error('socket hang up'),
    ...[
      'ENOTFOUND',
      'ECONNRESET',
      'ETIMEDOUT',
      'ECONNREFUSED',
      'EAI_AGAIN',
      'EPIPE',
      'ERR_NETWORK_CHANGED',
      'ERR_INTERNET_DISCONNECTED',
    ].map((code) => Object.assign(new Error('transport failure'), { code })),
    null,
    'string',
    { code: 'HTTP_ERROR_503' },
    new Error('bare failure'),
    Object.assign(new Error('artifact missing'), { code: 'HTTP_ERROR_404' }),
    Object.assign(new Error('GitHub feed invalid'), { code: 'ERR_UPDATER_INVALID_RELEASE_FEED' }),
    Object.assign(new Error('rate limited'), { code: 'HTTP_ERROR_429' }),
    Object.assign(new Error('not an exact HTTP status code'), { code: 'HTTP_ERROR_5030' }),
    Object.assign(new Error('proxy-looking message only'), { code: 'SOMETHING_ELSE' }),
  ])('shouldFallBackFromProxy rejects errors outside the allowlist %#', (err) => {
    expect(shouldFallBackFromProxy(err)).toBe(false);
  });
});

describe('stuck-hint logic (AC17, D12)', () => {
  test('update-not-available updates lastSuccessfulCheckAt', () => {
    const { rig } = makeRig();
    rig.updater.emit('update-not-available', { version: '0.3.1' });
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());
  });

  test('update-available also counts as a successful check', () => {
    const { rig } = makeRig();
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());
  });

  test('error does NOT update lastSuccessfulCheckAt', () => {
    const { rig } = makeRig({ lastSuccessfulCheckAt: '2026-01-01T00:00:00.000Z' });
    rig.updater.emit('error', new Error('boom'));
    expect(rig.state.lastSuccessfulCheckAt).toBe('2026-01-01T00:00:00.000Z');
  });

  test('>7 days since last success + error fires ok:update:stuck-hint exactly once', () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const { rig } = makeRig({
      lastSuccessfulCheckAt: eightDaysAgo,
      stuckHintShown: false,
    });
    rig.now = new Date();

    rig.updater.emit('error', new Error('network'));
    const hint = rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint');
    expect(hint).toHaveLength(1);
    expect(hint[0]?.payload).toEqual({ downloadUrl: STUCK_HINT_DOWNLOAD_URL });
    expect(rig.state.stuckHintShown).toBe(true);
    expect(rig.dispatches).toContain('stuck-hint-toast-c' as DispatchKind);

    rig.updater.emit('error', new Error('network again'));
    const hint2 = rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint');
    expect(hint2).toHaveLength(1);
  });

  test('<7 days since last success + error does NOT fire stuck-hint', () => {
    const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString();
    const { rig } = makeRig({
      lastSuccessfulCheckAt: sixDaysAgo,
      stuckHintShown: false,
    });
    rig.now = new Date();
    rig.updater.emit('error', new Error('network'));
    const hint = rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint');
    expect(hint).toHaveLength(0);
    expect(rig.state.stuckHintShown).toBe(false);
  });

  test('no baseline (lastSuccessfulCheckAt=null) + error does NOT fire — fresh install cannot be stuck', () => {
    const { rig } = makeRig({ lastSuccessfulCheckAt: null, stuckHintShown: false });
    rig.updater.emit('error', new Error('boom'));
    expect(rig.captured).toHaveLength(0);
    expect(rig.state.stuckHintShown).toBe(false);
  });

  test('successful check resets stuckHintShown so gate re-arms', () => {
    const { rig } = makeRig({
      lastSuccessfulCheckAt: '2026-01-01T00:00:00.000Z',
      stuckHintShown: true,
    });
    rig.updater.emit('update-not-available', {});
    expect(rig.state.stuckHintShown).toBe(false);
    expect(rig.state.lastSuccessfulCheckAt).toBe(rig.now.toISOString());

    rig.state.lastSuccessfulCheckAt = new Date(
      rig.now.getTime() - 8 * 24 * 60 * 60 * 1000,
    ).toISOString();
    rig.updater.emit('error', new Error('stuck again'));
    const hint = rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint');
    expect(hint).toHaveLength(1);
    expect(rig.state.stuckHintShown).toBe(true);
  });

  test('malformed lastSuccessfulCheckAt (not ISO) — does not throw, no dispatch', () => {
    const { rig } = makeRig({
      lastSuccessfulCheckAt: 'not-a-date',
      stuckHintShown: false,
    });
    expect(() => rig.updater.emit('error', new Error('boom'))).not.toThrow();
    expect(rig.captured).toHaveLength(0);
  });

  test('STUCK_HINT_THRESHOLD_MS equals 7 days', () => {
    expect(STUCK_HINT_THRESHOLD_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe('first-launch version notice (Toast B — AC7, D9)', () => {
  test('lastSeenVersion differs from current → dispatch whats-new + update state', () => {
    const { rig } = makeRig({ lastSeenVersion: '0.3.0', appVersion: '0.3.1' });
    const whatsNew = rig.captured.filter((c) => c.channel === 'ok:update:whats-new');
    expect(whatsNew).toHaveLength(1);
    expect(whatsNew[0]?.payload).toEqual({
      version: '0.3.1',
      releaseUrl: releaseUrlFor('0.3.1'),
    });
    expect(rig.state.lastSeenVersion).toBe('0.3.1');
    expect(rig.dispatches).toContain('whats-new-toast-b' as DispatchKind);
  });

  test('lastSeenVersion === current → no dispatch, no state change', () => {
    const { rig } = makeRig({ lastSeenVersion: '0.3.1', appVersion: '0.3.1' });
    const whatsNew = rig.captured.filter((c) => c.channel === 'ok:update:whats-new');
    expect(whatsNew).toHaveLength(0);
    expect(rig.state.lastSeenVersion).toBe('0.3.1');
  });

  test('lastSeenVersion is null (fresh install) → no dispatch, state seeds silently', () => {
    const { rig } = makeRig({ lastSeenVersion: null, appVersion: '0.3.1' });
    const whatsNew = rig.captured.filter((c) => c.channel === 'ok:update:whats-new');
    expect(whatsNew).toHaveLength(0);
    expect(rig.dispatches).not.toContain('whats-new-toast-b' as DispatchKind);
    expect(rig.state.lastSeenVersion).toBe('0.3.1');
  });

  test('releaseUrlFor produces the GitHub tag URL', () => {
    expect(releaseUrlFor('1.2.3')).toBe(
      'https://github.com/inkeep/openknowledge/releases/tag/v1.2.3',
    );
  });

  test('releaseUrlFor percent-encodes path-traversal chars (Finding #11)', () => {
    expect(releaseUrlFor('../../../etc/passwd')).toBe(
      'https://github.com/inkeep/openknowledge/releases/tag/v..%2F..%2F..%2Fetc%2Fpasswd',
    );
    expect(releaseUrlFor('1.2.3/..')).toBe(
      'https://github.com/inkeep/openknowledge/releases/tag/v1.2.3%2F..',
    );
  });
});

describe('boot-time stale versionPendingInstall reconciliation', () => {
  test('running version equals pending → cleared on boot (install-on-quit case)', () => {
    const { rig } = makeRig({ versionPendingInstall: '0.4.1', appVersion: '0.4.1' });
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.dispatches).toContain('stale-pending-cleared' as DispatchKind);
  });

  test('running version is past pending → cleared on boot (manual upgrade / catch-up case)', () => {
    const { rig } = makeRig({ versionPendingInstall: '0.4.0', appVersion: '0.4.1' });
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.dispatches).toContain('stale-pending-cleared' as DispatchKind);
  });

  test('running version is behind pending → preserved (genuinely pending update)', () => {
    const { rig } = makeRig({ versionPendingInstall: '0.4.2', appVersion: '0.4.1' });
    expect(rig.state.versionPendingInstall).toBe('0.4.2');
    expect(rig.dispatches).not.toContain('stale-pending-cleared' as DispatchKind);
  });

  test('versionPendingInstall is null → no-op (nothing to clear)', () => {
    const { rig } = makeRig({ versionPendingInstall: null, appVersion: '0.4.1' });
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.dispatches).not.toContain('stale-pending-cleared' as DispatchKind);
  });

  test('persist failure → state unchanged, no dispatch (gate not silently broken)', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const primaryWindow = makeFakeWindow([]);
    const state: AppState = { ...emptyState(), versionPendingInstall: '0.4.0' };
    const dispatches: DispatchKind[] = [];
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.4.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      onDispatch: (k) => dispatches.push(k),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    expect(state.versionPendingInstall).toBe('0.4.0');
    expect(dispatches).not.toContain('stale-pending-cleared' as DispatchKind);
  });
});

describe('boot-time failed-install detection', () => {
  test('handoff on record, long past the grace (same-MMP beta) → relaunch-failed w/ downloadUrl, re-arm, stays armed', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.16.0-beta.1',
    });
    const failed = rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.payload).toEqual({
      version: '0.16.0-beta.3',
      downloadUrl: STUCK_HINT_DOWNLOAD_URL,
    });
    expect(rig.state.attemptedInstall).toBe('0.16.0-beta.3');
    expect(rig.state.versionPendingInstall).toBe('0.16.0-beta.3');
    expect(rig.dispatches).toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.dispatches).not.toContain('attempted-install-reconciled' as DispatchKind);
  });

  test('a Cloud build whose install failed offers the Cloud download', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.81.5-cloud.1344',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.81.5-cloud.1343',
      buildChannel: 'cloud',
      manualDownloadUrl: manualDownloadUrl(DESKTOP_VARIANTS.cloud, 'darwin'),
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toEqual([
      {
        channel: 'ok:update:relaunch-failed',
        payload: {
          version: '0.81.5-cloud.1344',
          downloadUrl: 'https://openknowledge.ai/download/cloud',
        },
      },
    ]);
  });

  test('persistent failure across reboots keeps re-surfacing (attemptedInstall not consumed)', () => {
    const state: AppState = {
      ...emptyState(),
      lastSeenVersion: '0.16.0-beta.1',
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
    };
    const boot = () => {
      const captured: CapturedSend[] = [];
      const dispatches: DispatchKind[] = [];
      startAutoUpdater({
        updater: new FakeUpdater(),
        personalSettings: startCloudUpdateSettings().settings,
        ipcMain: makeFakeIpc(),
        readState: () => state,
        writeState: (next) => {
          Object.assign(state, next);
        },
        getPrimaryWindow: () => makeFakeWindow(captured),
        getAppVersion: () => '0.16.0-beta.1',
        isPackaged: true,
        clock: makeFakeClock(),
        now: () => new Date(),
        onDispatch: (k) => dispatches.push(k),
        logger: {
          info: vi.fn(() => {}),
          warn: vi.fn(() => {}),
          error: vi.fn(() => {}),
          debug: vi.fn(() => {}),
        },
      });
      return { captured, dispatches };
    };
    const first = boot();
    expect(first.dispatches).toContain('install-failed-on-boot' as DispatchKind);
    const second = boot();
    expect(second.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(
      1,
    );
    expect(second.dispatches).toContain('install-failed-on-boot' as DispatchKind);
  });

  test('attempted reached (running == attempted) → silently cleared, no failure notice', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.16.0-beta.3',
      attemptedInstallSurfacedCount: 2,
    });
    const failed = rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed');
    expect(failed).toHaveLength(0);
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.dispatches).toContain('attempted-install-reconciled' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
  });

  test('attempted reached (running past attempted, stable over beta) → silently cleared', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.16.0',
      attemptedInstallSurfacedCount: 2,
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.dispatches).toContain('attempted-install-reconciled' as DispatchKind);
  });

  test('no attemptedInstall → no-op (nothing to reconcile)', () => {
    const { rig } = makeRig({ attemptedInstall: null, appVersion: '0.16.0-beta.1' });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.dispatches).not.toContain('attempted-install-reconciled' as DispatchKind);
  });

  test('update-downloaded arms attemptedInstall alongside versionPendingInstall', () => {
    const { rig } = makeRig();
    rig.updater.emit('update-downloaded', { version: '0.16.0-beta.3' });
    expect(rig.state.versionPendingInstall).toBe('0.16.0-beta.3');
    expect(rig.state.attemptedInstall).toBe('0.16.0-beta.3');
  });

  test('cross-channel residue (stable attempted, beta running) → silently cleared, no notice', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.24.0',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      versionPendingInstall: '0.24.0',
      stagedInstallerPath: '/tmp/staged-cross-channel.deb',
      appVersion: '0.23.0-beta.1',
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.stagedInstallerPath).toBeNull();
    expect(rig.dispatches).toContain('attempted-install-cross-channel' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.dispatches).not.toContain('attempted-install-reconciled' as DispatchKind);
  });

  test('cross-channel residue (beta attempted, older stable running) → silently cleared', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.23.0-beta.5',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.22.0',
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.dispatches).toContain('attempted-install-cross-channel' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
  });

  test('same-channel failure below budget → surfaces AND increments the counter', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.16.0-beta.1',
      attemptedInstallSurfacedCount: 1,
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(1);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(2);
    expect(rig.dispatches).toContain('install-failed-on-boot' as DispatchKind);
  });

  test('retry budget exhausted → tombstones the version and keeps the staged build installable', () => {
    const { rig, handle } = makeRig({
      attemptedInstall: '0.17.0-beta.1',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      versionPendingInstall: '0.17.0-beta.1',
      stagedInstallerPath: '/tmp/staged-giveup.deb',
      appVersion: '0.16.0-beta.1',
      attemptedInstallSurfacedCount: INSTALL_FAILURE_MAX_SURFACES,
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.state.gaveUpOnVersion).toBe('0.17.0-beta.1');
    expect(rig.state.versionPendingInstall).toBe('0.17.0-beta.1');
    expect(rig.state.stagedInstallerPath).toBe('/tmp/staged-giveup.deb');
    expect(handle.getPendingUpdate()).toBeNull();
    expect(rig.dispatches).toContain('install-failed-giveup' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
  });

  test('surfaces exactly INSTALL_FAILURE_MAX_SURFACES times across reboots, then gives up', () => {
    const state: AppState = {
      ...emptyState(),
      lastSeenVersion: '0.16.0-beta.1',
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
    };
    const boot = () => {
      const captured: CapturedSend[] = [];
      const dispatches: DispatchKind[] = [];
      startAutoUpdater({
        updater: new FakeUpdater(),
        personalSettings: startCloudUpdateSettings().settings,
        ipcMain: makeFakeIpc(),
        readState: () => state,
        writeState: (next) => {
          Object.assign(state, next);
        },
        getPrimaryWindow: () => makeFakeWindow(captured),
        getAppVersion: () => '0.16.0-beta.1',
        isPackaged: true,
        clock: makeFakeClock(),
        now: () => new Date(),
        onDispatch: (k) => dispatches.push(k),
        logger: {
          info: vi.fn(() => {}),
          warn: vi.fn(() => {}),
          error: vi.fn(() => {}),
          debug: vi.fn(() => {}),
        },
      });
      return { captured, dispatches };
    };
    for (let i = 0; i < INSTALL_FAILURE_MAX_SURFACES; i++) {
      const b = boot();
      expect(b.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(1);
      expect(b.dispatches).toContain('install-failed-on-boot' as DispatchKind);
    }
    expect(state.attemptedInstallSurfacedCount).toBe(INSTALL_FAILURE_MAX_SURFACES);
    const giveup = boot();
    expect(giveup.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(
      0,
    );
    expect(giveup.dispatches).toContain('install-failed-giveup' as DispatchKind);
    expect(state.attemptedInstall).toBeNull();
    const after = boot();
    expect(after.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(after.dispatches).not.toContain('install-failed-giveup' as DispatchKind);
  });

  test('update-downloaded of a NEW version resets the surface counter', () => {
    const { rig } = makeRig({
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.16.0-beta.1',
      attemptedInstallSurfacedCount: 1,
    });
    expect(rig.state.attemptedInstallSurfacedCount).toBe(2);
    rig.updater.emit('update-downloaded', { version: '0.16.0-beta.5' });
    expect(rig.state.attemptedInstall).toBe('0.16.0-beta.5');
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
  });

  test('update-downloaded of the SAME version preserves the surface counter', () => {
    const { rig } = makeRig({
      isPackaged: false,
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.16.0-beta.1',
      attemptedInstallSurfacedCount: 2,
    });
    rig.updater.emit('update-downloaded', { version: '0.16.0-beta.3' });
    expect(rig.state.versionPendingInstall).toBe('0.16.0-beta.3');
    expect(rig.state.attemptedInstall).toBe('0.16.0-beta.3');
    expect(rig.state.attemptedInstallSurfacedCount).toBe(2);
  });

  test('persist failure on the cross-channel branch → no clear, no dispatch', () => {
    const captured: CapturedSend[] = [];
    const state: AppState = {
      ...emptyState(),
      lastSeenVersion: '0.23.0-beta.1',
      attemptedInstall: '0.24.0',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
    };
    const dispatches: DispatchKind[] = [];
    startAutoUpdater({
      updater: new FakeUpdater(),
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: makeFakeIpc(),
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => makeFakeWindow(captured),
      getAppVersion: () => '0.23.0-beta.1',
      isPackaged: true,
      clock: makeFakeClock(),
      now: () => new Date(),
      onDispatch: (k) => dispatches.push(k),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    expect(dispatches).not.toContain('attempted-install-cross-channel' as DispatchKind);
    expect(state.attemptedInstall).toBe('0.24.0');
  });

  test('persist failure on the never-committed re-offer → no dispatch, no toast, record stays armed', () => {
    const captured: CapturedSend[] = [];
    const state: AppState = {
      ...emptyState(),
      lastSeenVersion: '0.16.0-beta.1',
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: null,
    };
    const warn = vi.fn(() => {});
    const dispatches: DispatchKind[] = [];
    startAutoUpdater({
      updater: new FakeUpdater(),
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: makeFakeIpc(),
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => makeFakeWindow(captured),
      getAppVersion: () => '0.16.0-beta.1',
      isPackaged: true,
      clock: makeFakeClock(),
      now: () => new Date(),
      onDispatch: (k) => dispatches.push(k),
      logger: {
        info: vi.fn(() => {}),
        warn,
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });

    expect(dispatches).not.toContain('install-never-committed-reoffered' as DispatchKind);
    expect(captured.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(0);
    expect(state.attemptedInstall).toBe('0.16.0-beta.3');
    expect(warn).toHaveBeenCalledWith(
      'failed to persist install-never-committed-reoffered',
      expect.objectContaining({ attempted: '0.16.0-beta.3', running: '0.16.0-beta.1' }),
    );
  });

  test('persist failure on the giveup branch → record stays armed, no dispatch', () => {
    const captured: CapturedSend[] = [];
    const state: AppState = {
      ...emptyState(),
      lastSeenVersion: '0.16.0-beta.1',
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      attemptedInstallSurfacedCount: INSTALL_FAILURE_MAX_SURFACES,
    };
    const dispatches: DispatchKind[] = [];
    startAutoUpdater({
      updater: new FakeUpdater(),
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: makeFakeIpc(),
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => makeFakeWindow(captured),
      getAppVersion: () => '0.16.0-beta.1',
      isPackaged: true,
      clock: makeFakeClock(),
      now: () => new Date(),
      onDispatch: (k) => dispatches.push(k),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    expect(dispatches).not.toContain('install-failed-giveup' as DispatchKind);
    expect(state.attemptedInstall).toBe('0.16.0-beta.3');
    expect(state.attemptedInstallSurfacedCount).toBe(INSTALL_FAILURE_MAX_SURFACES);
  });

  test('persist failure on the failure branch → no broadcast, no dispatch', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    const state: AppState = {
      ...emptyState(),
      lastSeenVersion: '0.16.0-beta.1',
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
    };
    const dispatches: DispatchKind[] = [];
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.16.0-beta.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      onDispatch: (k) => dispatches.push(k),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    expect(captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(state.attemptedInstall).toBe('0.16.0-beta.3');
  });

  test('persist failure on the success branch → attemptedInstall stays armed, no dispatch', () => {
    const state: AppState = {
      ...emptyState(),
      lastSeenVersion: '0.16.0-beta.3',
      attemptedInstall: '0.16.0-beta.3',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
    };
    const dispatches: DispatchKind[] = [];
    startAutoUpdater({
      updater: new FakeUpdater(),
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: makeFakeIpc(),
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => makeFakeWindow([]),
      getAppVersion: () => '0.16.0-beta.3',
      isPackaged: true,
      clock: makeFakeClock(),
      now: () => new Date(),
      onDispatch: (k) => dispatches.push(k),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    expect(state.attemptedInstall).toBe('0.16.0-beta.3');
    expect(dispatches).not.toContain('attempted-install-reconciled' as DispatchKind);
  });

  test('retiring the attempted-install record retires its handoff moment with it', () => {
    const STALE_HANDOFF = new Date('2026-04-20T12:00:00.000Z').getTime();

    const { rig: reconciled } = makeRig({
      attemptedInstall: '0.16.0-beta.3',
      appVersion: '0.16.0-beta.3',
      attemptedInstallHandoffAt: STALE_HANDOFF,
      attemptedInstallDeferredBoots: 2,
    });
    expect(reconciled.dispatches).toContain('attempted-install-reconciled' as DispatchKind);
    expect(reconciled.state.attemptedInstall).toBeNull();
    expect(reconciled.state.attemptedInstallHandoffAt).toBeNull();
    expect(reconciled.state.attemptedInstallDeferredBoots).toBe(0);

    const { rig: crossChannel } = makeRig({
      attemptedInstall: '0.23.0-beta.5',
      appVersion: '0.22.0',
      attemptedInstallHandoffAt: STALE_HANDOFF,
      attemptedInstallDeferredBoots: 2,
    });
    expect(crossChannel.dispatches).toContain('attempted-install-cross-channel' as DispatchKind);
    expect(crossChannel.state.attemptedInstall).toBeNull();
    expect(crossChannel.state.attemptedInstallHandoffAt).toBeNull();
    expect(crossChannel.state.attemptedInstallDeferredBoots).toBe(0);

    const { rig: gaveUp } = makeRig({
      attemptedInstall: '0.17.0-beta.1',
      appVersion: '0.16.0-beta.1',
      attemptedInstallSurfacedCount: INSTALL_FAILURE_MAX_SURFACES,
      attemptedInstallHandoffAt: STALE_HANDOFF,
      attemptedInstallDeferredBoots: 2,
    });
    expect(gaveUp.dispatches).toContain('install-failed-giveup' as DispatchKind);
    expect(gaveUp.state.attemptedInstall).toBeNull();
    expect(gaveUp.state.attemptedInstallHandoffAt).toBeNull();
    expect(gaveUp.state.attemptedInstallDeferredBoots).toBe(0);
  });
});

describe('boot-time failed-install detection — install still in flight', () => {
  const RUNNING = '0.53.0-beta.0';
  const ATTEMPTED = '0.54.0-beta.0';
  const STAGED_AT = new Date('2026-08-12T00:24:18.000Z');
  const HANDED_OFF_AT = new Date('2026-08-12T00:40:04.000Z');
  const SECOND = 1_000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;

  async function stageAndCommit(
    via: 'relaunch-click' | 'plain-quit' | 'unobserved-quit',
    overrides: { running?: string; attempted?: string; committedAt?: Date } = {},
  ): Promise<AppState> {
    const { rig, handle } = makeRig({
      appVersion: overrides.running ?? RUNNING,
      platform: 'darwin',
    });
    rig.now = STAGED_AT;
    rig.updater.emit('update-downloaded', { version: overrides.attempted ?? ATTEMPTED });
    rig.now = overrides.committedAt ?? HANDED_OFF_AT;
    if (via === 'relaunch-click')
      await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    else if (via === 'plain-quit') await plainQuit(handle);
    return rig.state;
  }

  function reopenAt(state: AppState, at: Date, running: string = RUNNING): TestRig {
    const { rig } = makeRig({ ...state, appVersion: running, platform: 'darwin', nowAt: at });
    return rig;
  }

  const failureCards = (rig: TestRig): CapturedSend[] =>
    rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed');

  const reofferCards = (rig: TestRig): CapturedSend[] =>
    rig.captured.filter((c) => c.channel === 'ok:update:downloaded');

  async function reopenAndQuit(
    state: AppState,
    at: Date,
    versions: { running: string; attempted: string },
  ): Promise<TestRig> {
    const { rig, handle } = makeRig({
      ...state,
      appVersion: versions.running,
      platform: 'darwin',
      nowAt: at,
    });
    rig.now = new Date(at.getTime() + 10 * SECOND);
    rig.updater.emit('update-downloaded', { version: versions.attempted });
    rig.now = new Date(at.getTime() + 20 * SECOND);
    await plainQuit(handle);
    return rig;
  }

  test('reopened while the handed-off install may still be running → no failure verdict', async () => {
    const rig = reopenAt(
      await stageAndCommit('relaunch-click'),
      new Date(HANDED_OFF_AT.getTime() + 62 * SECOND),
    );

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.state.attemptedInstall).toBe(ATTEMPTED);
  });

  test('reopened deep in the observed install-duration range → still no failure verdict', async () => {
    const rig = reopenAt(
      await stageAndCommit('relaunch-click'),
      new Date(HANDED_OFF_AT.getTime() + 4 * MINUTE),
    );

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
  });

  test('reopened long after the handoff → the failure notice still fires', async () => {
    const rig = reopenAt(
      await stageAndCommit('relaunch-click'),
      new Date(HANDED_OFF_AT.getTime() + 24 * HOUR),
    );

    expect(failureCards(rig)).toHaveLength(1);
    expect(failureCards(rig)[0]?.payload).toEqual({
      version: ATTEMPTED,
      downloadUrl: STUCK_HINT_DOWNLOAD_URL,
    });
    expect(rig.dispatches).toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBe(ATTEMPTED);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(1);
  });

  test('reopened moments after a plain quit committed the install → no failure verdict', async () => {
    const rig = reopenAt(
      await stageAndCommit('plain-quit'),
      new Date(HANDED_OFF_AT.getTime() + 45 * SECOND),
    );

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.state.attemptedInstall).toBe(ATTEMPTED);
  });

  test('a session between the staging and the plain quit is not charged against the install', async () => {
    const QUIT_AT = new Date(STAGED_AT.getTime() + 3 * HOUR);
    const rig = reopenAt(
      await stageAndCommit('plain-quit', { committedAt: QUIT_AT }),
      new Date(QUIT_AT.getTime() + 1 * MINUTE),
    );

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.state.attemptedInstall).toBe(ATTEMPTED);
  });

  test('reopened a day after a plain quit committed the install → the failure notice still fires', async () => {
    const rig = reopenAt(
      await stageAndCommit('plain-quit'),
      new Date(HANDED_OFF_AT.getTime() + 24 * HOUR),
    );

    expect(failureCards(rig)).toHaveLength(1);
    expect(rig.dispatches).toContain('install-failed-on-boot' as DispatchKind);
  });

  test('a session that recorded no handoff is re-offered once nothing can still be installing', async () => {
    const rig = reopenAt(
      await stageAndCommit('unobserved-quit'),
      new Date(STAGED_AT.getTime() + 2 * HOUR),
    );

    expect(rig.dispatches).toContain('install-never-committed-reoffered' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-in-flight-deferred' as DispatchKind);
    expect(failureCards(rig)).toHaveLength(0);
    expect(reofferCards(rig)).toHaveLength(1);
    expect(reofferCards(rig)[0]?.payload).toEqual({ version: ATTEMPTED });
    expect(rig.state.versionPendingInstall).toBe(ATTEMPTED);
    expect(rig.state.attemptedInstall).toBe(ATTEMPTED);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
  });

  test('a never-committed attempt inside the grace defers rather than re-offering', async () => {
    const rig = reopenAt(
      await stageAndCommit('unobserved-quit'),
      new Date(STAGED_AT.getTime() + 45 * SECOND),
    );

    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-never-committed-reoffered' as DispatchKind);
    expect(reofferCards(rig)).toHaveLength(0);
    expect(failureCards(rig)).toHaveLength(0);
  });

  test('a session that recorded no handoff never becomes a failure verdict, however long ago', async () => {
    const rig = reopenAt(
      await stageAndCommit('unobserved-quit'),
      new Date(STAGED_AT.getTime() + 24 * HOUR),
    );

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.dispatches).toContain('install-never-committed-reoffered' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBe(ATTEMPTED);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
  });

  test('repeated never-committed boots keep re-offering instead of spending the give-up budget', async () => {
    let state = await stageAndCommit('unobserved-quit');
    for (let boot = 1; boot <= 4; boot += 1) {
      const rig = reopenAt(state, new Date(STAGED_AT.getTime() + boot * 24 * HOUR));
      expect(failureCards(rig)).toHaveLength(0);
      expect(rig.dispatches).not.toContain('install-failed-giveup' as DispatchKind);
      expect(reofferCards(rig)).toHaveLength(1);
      expect(rig.state.versionPendingInstall).toBe(ATTEMPTED);
      state = rig.state;
    }
  });

  test('an install record staged by a different build is cleared on boot, not surfaced as a failure', () => {
    const { rig } = makeRig({
      appVersion: '0.77.1-cloud.436',
      platform: 'darwin',
      lastSeenVersion: '0.78.0-cloud.2',
      versionPendingInstall: '0.78.0-cloud.3',
      versionPendingInstallStagedAt: STAGED_AT.getTime(),
      attemptedInstall: '0.78.0-cloud.3',
      attemptedInstallHandoffAt: HANDED_OFF_AT.getTime(),
      nowAt: new Date(HANDED_OFF_AT.getTime() + 16 * HOUR),
    });

    expect(rig.dispatches).toContain('attempted-install-foreign-build' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(failureCards(rig)).toHaveLength(0);
    expect(reofferCards(rig)).toHaveLength(0);
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.lastSeenVersion).toBe('0.77.1-cloud.436');
  });

  test('a re-offer taken and then failing still produces a failure verdict on the next boot', async () => {
    const reoffered = reopenAt(
      await stageAndCommit('unobserved-quit'),
      new Date(STAGED_AT.getTime() + 24 * HOUR),
    );
    expect(reoffered.dispatches).toContain('install-never-committed-reoffered' as DispatchKind);

    reoffered.now = new Date(STAGED_AT.getTime() + 24 * HOUR + MINUTE);
    reoffered.updater.emit('update-downloaded', { version: ATTEMPTED });
    await reoffered.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(reoffered.state.attemptedInstallHandoffAt).not.toBeNull();

    const reclaim = vi.fn();
    const { rig: afterFailedClick } = makeRig({
      ...reoffered.state,
      appVersion: RUNNING,
      platform: 'darwin',
      nowAt: new Date(STAGED_AT.getTime() + 48 * HOUR),
      reclaimStagedUpdateCache: reclaim,
    });

    expect(afterFailedClick.dispatches).toContain('install-failed-on-boot' as DispatchKind);
    expect(failureCards(afterFailedClick)).toHaveLength(1);
    expect(failureCards(afterFailedClick)[0]?.payload).toEqual({
      version: ATTEMPTED,
      downloadUrl: STUCK_HINT_DOWNLOAD_URL,
    });
    expect(reclaim).not.toHaveBeenCalled();
  });

  test('the re-arm is what restores an offer the stale-pending reconciliation cleared', async () => {
    const rig = reopenAt(
      await stageAndCommit('unobserved-quit', {
        running: '0.16.0-beta.1',
        attempted: '0.16.0-beta.3',
      }),
      new Date(STAGED_AT.getTime() + 24 * HOUR),
      '0.16.0-beta.1',
    );

    expect(rig.dispatches).toContain('stale-pending-cleared' as DispatchKind);
    expect(rig.dispatches).toContain('install-never-committed-reoffered' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBe('0.16.0-beta.3');
    expect(reofferCards(rig)).toHaveLength(1);
  });

  test('a recorded handoff is still judged on its age — the in-flight grace is untouched', async () => {
    const committed = await stageAndCommit('plain-quit');

    const early = reopenAt(committed, new Date(HANDED_OFF_AT.getTime() + 45 * SECOND));
    expect(early.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(early.dispatches).not.toContain('install-never-committed-reoffered' as DispatchKind);

    const late = reopenAt(committed, new Date(HANDED_OFF_AT.getTime() + 24 * HOUR));
    expect(late.dispatches).toContain('install-failed-on-boot' as DispatchKind);
    expect(late.dispatches).not.toContain('install-never-committed-reoffered' as DispatchKind);
    expect(failureCards(late)).toHaveLength(1);
  });

  test('the uninstall quit claims no handoff', async () => {
    const { rig, handle } = makeRig({ appVersion: RUNNING, platform: 'darwin' });
    rig.now = STAGED_AT;
    rig.updater.emit('update-downloaded', { version: ATTEMPTED });
    handle.suppressAutoInstallOnQuit();
    rig.now = HANDED_OFF_AT;
    await plainQuit(handle);

    expect(rig.native.checkForUpdates).not.toHaveBeenCalled();
    expect(rig.state.attemptedInstallHandoffAt).toBeNull();
    expect(rig.state.attemptedInstallStagingAgeMs).toBeNull();
  });

  test('a second quit in the session that handed off does not buy the attempt a fresh window', async () => {
    const { rig, handle } = makeRig({ appVersion: RUNNING, platform: 'darwin' });
    rig.now = STAGED_AT;
    rig.updater.emit('update-downloaded', { version: ATTEMPTED });
    rig.now = HANDED_OFF_AT;
    await plainQuit(handle);
    rig.now = new Date(HANDED_OFF_AT.getTime() + 25 * MINUTE);
    await plainQuit(handle);

    expect(rig.state.attemptedInstallHandoffAt).toBe(HANDED_OFF_AT.getTime());
    expect(rig.state.attemptedInstallStagingAgeMs).toBe(
      HANDED_OFF_AT.getTime() - STAGED_AT.getTime(),
    );
  });

  test('a quit re-handing off an attempt does not buy it a fresh window', async () => {
    const state = await stageAndCommit('plain-quit');
    const { rig, handle } = makeRig({ ...state, appVersion: RUNNING, platform: 'win32' });
    rig.now = new Date(HANDED_OFF_AT.getTime() + 25 * MINUTE);
    handle.recordInstallHandoffOnQuit();

    expect(rig.state.attemptedInstallHandoffAt).toBe(HANDED_OFF_AT.getTime());
    expect(rig.state.attemptedInstallStagingAgeMs).toBe(
      HANDED_OFF_AT.getTime() - STAGED_AT.getTime(),
    );

    const later = reopenAt(rig.state, new Date(HANDED_OFF_AT.getTime() + 31 * MINUTE));
    expect(failureCards(later)).toHaveLength(1);
    expect(later.dispatches).toContain('install-failed-on-boot' as DispatchKind);
  });

  test('deferring does not spend the surfacing budget', async () => {
    let state = await stageAndCommit('relaunch-click');
    const first = reopenAt(state, new Date(HANDED_OFF_AT.getTime() + 20 * SECOND));
    expect(failureCards(first)).toHaveLength(0);
    state = first.state;

    const second = reopenAt(state, new Date(HANDED_OFF_AT.getTime() + 90 * SECOND));
    expect(failureCards(second)).toHaveLength(0);
    state = second.state;

    const later = reopenAt(state, new Date(HANDED_OFF_AT.getTime() + 24 * HOUR));
    expect(failureCards(later)).toHaveLength(1);
    expect(later.state.attemptedInstallSurfacedCount).toBe(1);
  });

  test('an install that never lands is reported even when every reopen looks fresh', async () => {
    const RUNNING_BETA = '0.54.0-beta.0';
    const ATTEMPTED_BETA = '0.54.0-beta.1';
    const versions = { running: RUNNING_BETA, attempted: ATTEMPTED_BETA };

    let state = await stageAndCommit('relaunch-click', versions);
    let reopenedAt = new Date(HANDED_OFF_AT.getTime() + 45 * SECOND);
    for (let cycle = 1; cycle <= 3; cycle++) {
      const rig = await reopenAndQuit(state, reopenedAt, versions);
      expect(failureCards(rig)).toHaveLength(0);
      expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
      expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
      expect(rig.dispatches).not.toContain('update-downloaded-deduped' as DispatchKind);
      expect(rig.state.attemptedInstallHandoffAt).toBe(reopenedAt.getTime() + 20 * SECOND);
      state = rig.state;
      reopenedAt = new Date(reopenedAt.getTime() + 1 * MINUTE);
    }

    const reported = reopenAt(state, reopenedAt, RUNNING_BETA);
    expect(failureCards(reported)).toHaveLength(1);
    expect(failureCards(reported)[0]?.payload).toEqual({
      version: ATTEMPTED_BETA,
      downloadUrl: STUCK_HINT_DOWNLOAD_URL,
    });
    expect(reported.dispatches).toContain('install-failed-on-boot' as DispatchKind);
    expect(reported.dispatches).not.toContain('install-in-flight-deferred' as DispatchKind);
    expect(reported.state.attemptedInstallSurfacedCount).toBe(1);
    expect(reported.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('did not take'),
      expect.objectContaining({ handoffAgeMs: 40 * SECOND }),
    );
  });

  test('a boot that cannot record the hold still holds', async () => {
    const state = await stageAndCommit('relaunch-click');
    const captured: CapturedSend[] = [];
    const dispatches: DispatchKind[] = [];
    startAutoUpdater({
      updater: new FakeUpdater(),
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: makeFakeIpc(),
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => makeFakeWindow(captured),
      getAppVersion: () => RUNNING,
      isPackaged: true,
      platform: 'darwin',
      clock: makeFakeClock(),
      now: () => new Date(HANDED_OFF_AT.getTime() + 62 * SECOND),
      onDispatch: (k) => dispatches.push(k),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });

    expect(captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(state.attemptedInstallDeferredBoots).toBe(0);
  });

  test('a newly attempted version gets its own hold, a re-armed one keeps the old', async () => {
    const RUNNING_BETA = '0.54.0-beta.0';
    const ATTEMPTED_BETA = '0.54.0-beta.1';
    const versions = { running: RUNNING_BETA, attempted: ATTEMPTED_BETA };

    let state = await stageAndCommit('relaunch-click', versions);
    let reopenedAt = new Date(HANDED_OFF_AT.getTime() + 45 * SECOND);
    for (let cycle = 1; cycle <= 3; cycle++) {
      const rig = await reopenAndQuit(state, reopenedAt, versions);
      expect(failureCards(rig)).toHaveLength(0);
      state = rig.state;
      reopenedAt = new Date(reopenedAt.getTime() + 1 * MINUTE);
    }
    expect(failureCards(reopenAt(state, reopenedAt, RUNNING_BETA))).toHaveLength(1);

    const NEXT = '0.55.0-beta.0';
    const { rig: restaged, handle } = makeRig({
      ...state,
      appVersion: RUNNING_BETA,
      platform: 'darwin',
      nowAt: reopenedAt,
    });
    restaged.now = new Date(reopenedAt.getTime() + 1 * MINUTE);
    restaged.updater.emit('update-downloaded', { version: NEXT });
    expect(restaged.state.attemptedInstall).toBe(NEXT);
    restaged.now = new Date(reopenedAt.getTime() + 2 * MINUTE);
    await plainQuit(handle);

    const fresh = reopenAt(
      restaged.state,
      new Date(reopenedAt.getTime() + 3 * MINUTE),
      RUNNING_BETA,
    );
    expect(failureCards(fresh)).toHaveLength(0);
    expect(fresh.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(fresh.state.attemptedInstall).toBe(NEXT);
  });

  test('a handoff the clock cannot make sense of → fail closed, the notice fires', async () => {
    const rig = reopenAt(
      await stageAndCommit('relaunch-click'),
      new Date(HANDED_OFF_AT.getTime() - 1 * HOUR),
    );

    expect(failureCards(rig)).toHaveLength(1);
    expect(rig.dispatches).toContain('install-failed-on-boot' as DispatchKind);
  });

  test('same-MMP beta bump committed by a plain quit → no failure verdict', async () => {
    const RUNNING_BETA = '0.54.0-beta.0';
    const ATTEMPTED_BETA = '0.54.0-beta.1';
    const rig = reopenAt(
      await stageAndCommit('plain-quit', { running: RUNNING_BETA, attempted: ATTEMPTED_BETA }),
      new Date(HANDED_OFF_AT.getTime() + 45 * SECOND),
      RUNNING_BETA,
    );

    expect(rig.dispatches).toContain('stale-pending-cleared' as DispatchKind);

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.state.attemptedInstall).toBe(ATTEMPTED_BETA);
  });

  test('an unobserved commit on a same-MMP beta bump still defers', async () => {
    const RUNNING_BETA = '0.54.0-beta.0';
    const ATTEMPTED_BETA = '0.54.0-beta.1';
    const rig = reopenAt(
      await stageAndCommit('unobserved-quit', {
        running: RUNNING_BETA,
        attempted: ATTEMPTED_BETA,
      }),
      new Date(STAGED_AT.getTime() + 45 * SECOND),
      RUNNING_BETA,
    );

    expect(rig.dispatches).toContain('stale-pending-cleared' as DispatchKind);
    expect(rig.state.attemptedInstallHandoffAt).toBeNull();

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.logger.info).toHaveBeenCalledWith(
      expect.stringContaining('defer'),
      expect.objectContaining({ recordedHandoff: false, handoffAt: STAGED_AT.getTime() }),
    );
  });

  test('an unobserved commit on a same-MMP beta bump survives a second reopen inside the window', {
    tags: ['known-bug'],
    meta: {
      issue: 'https://linear.app/inkeep/issue/PRD-8291',
      owner: 'get-main-green',
      until: '2026-12-31',
    },
  }, async () => {
    const RUNNING_BETA = '0.54.0-beta.0';
    const ATTEMPTED_BETA = '0.54.0-beta.1';
    const first = reopenAt(
      await stageAndCommit('unobserved-quit', {
        running: RUNNING_BETA,
        attempted: ATTEMPTED_BETA,
      }),
      new Date(STAGED_AT.getTime() + 45 * SECOND),
      RUNNING_BETA,
    );
    expect(first.dispatches).toContain('install-in-flight-deferred' as DispatchKind);

    const second = reopenAt(first.state, new Date(STAGED_AT.getTime() + 3 * MINUTE), RUNNING_BETA);
    await expectKnownBug(/install-never-committed-reoffered/, () => {
      expect(second.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
      expect(second.dispatches).not.toContain('install-never-committed-reoffered' as DispatchKind);
      expect(failureCards(second)).toHaveLength(0);
    });
  });

  test('a same-MMP beta bump survives a SECOND reopen inside the window', async () => {
    const RUNNING_BETA = '0.54.0-beta.0';
    const ATTEMPTED_BETA = '0.54.0-beta.1';
    const first = reopenAt(
      await stageAndCommit('plain-quit', { running: RUNNING_BETA, attempted: ATTEMPTED_BETA }),
      new Date(HANDED_OFF_AT.getTime() + 45 * SECOND),
      RUNNING_BETA,
    );
    expect(first.dispatches).toContain('stale-pending-cleared' as DispatchKind);
    expect(failureCards(first)).toHaveLength(0);

    const second = reopenAt(
      first.state,
      new Date(HANDED_OFF_AT.getTime() + 3 * MINUTE),
      RUNNING_BETA,
    );

    expect(failureCards(second)).toHaveLength(0);
    expect(second.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(second.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(second.state.attemptedInstallSurfacedCount).toBe(0);
  });

  test('a long wait before the click is measured from the click, not from the staging', async () => {
    const CLICKED_AT = new Date(STAGED_AT.getTime() + 3 * HOUR);
    const rig = reopenAt(
      await stageAndCommit('relaunch-click', { committedAt: CLICKED_AT }),
      new Date(CLICKED_AT.getTime() + 1 * MINUTE),
    );

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(rig.state.attemptedInstall).toBe(ATTEMPTED);
  });

  test('a deferred boot records how long ago the install was handed off', async () => {
    const rig = reopenAt(
      await stageAndCommit('relaunch-click'),
      new Date(HANDED_OFF_AT.getTime() + 62 * SECOND),
    );

    expect(rig.logger.info).toHaveBeenCalledWith(
      expect.stringContaining('defer'),
      expect.objectContaining({
        attempted: ATTEMPTED,
        handoffAgeMs: 62 * SECOND,
        handoffAt: HANDED_OFF_AT.getTime(),
        stagingAgeMs: HANDED_OFF_AT.getTime() - STAGED_AT.getTime(),
      }),
    );
  });

  test('a boot ten minutes after the handoff still defers', async () => {
    const rig = reopenAt(
      await stageAndCommit('relaunch-click'),
      new Date(HANDED_OFF_AT.getTime() + 10 * MINUTE),
    );

    expect(failureCards(rig)).toHaveLength(0);
    expect(rig.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
  });

  test('a boot two hours after the handoff fires the notice', async () => {
    const rig = reopenAt(
      await stageAndCommit('relaunch-click'),
      new Date(HANDED_OFF_AT.getTime() + 2 * HOUR),
    );

    expect(failureCards(rig)).toHaveLength(1);
    expect(rig.dispatches).toContain('install-failed-on-boot' as DispatchKind);
  });

  test('a re-armed artifact records its own handoff instead of inheriting the last one', async () => {
    const NEXT = '0.55.0-beta.0';
    const RESTAGED_AT = new Date(HANDED_OFF_AT.getTime() + 5 * HOUR);
    const REQUIT_AT = new Date(RESTAGED_AT.getTime() + 10 * MINUTE);

    const { rig, handle } = makeRig({ appVersion: RUNNING, platform: 'win32' });
    rig.now = STAGED_AT;
    rig.updater.emit('update-downloaded', { version: ATTEMPTED });
    rig.now = HANDED_OFF_AT;
    handle.recordInstallHandoffOnQuit();

    rig.now = RESTAGED_AT;
    rig.updater.emit('update-downloaded', { version: NEXT });
    expect(rig.state.attemptedInstall).toBe(NEXT);
    expect(rig.state.attemptedInstallHandoffAt).toBeNull();

    rig.now = REQUIT_AT;
    handle.recordInstallHandoffOnQuit();
    expect(rig.state.attemptedInstallHandoffAt).toBe(REQUIT_AT.getTime());

    const reopened = reopenAt(rig.state, new Date(REQUIT_AT.getTime() + 45 * SECOND));
    expect(failureCards(reopened)).toHaveLength(0);
    expect(reopened.dispatches).toContain('install-in-flight-deferred' as DispatchKind);
    expect(reopened.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
  });
});

describe('installReached (prerelease-aware compare)', () => {
  test('equal versions → true', () => {
    expect(installReached('0.16.0-beta.3', '0.16.0-beta.3')).toBe(true);
    expect(installReached('1.2.3', '1.2.3')).toBe(true);
  });
  test('same MMP, running beta is behind attempted beta → false (the PRD-7149 case)', () => {
    expect(installReached('0.16.0-beta.1', '0.16.0-beta.3')).toBe(false);
    expect(installReached('0.16.0-beta.2', '0.16.0-beta.10')).toBe(false);
  });
  test('same MMP, running beta is ahead → true', () => {
    expect(installReached('0.16.0-beta.5', '0.16.0-beta.3')).toBe(true);
  });
  test('stable outranks a prerelease of the same MMP', () => {
    expect(installReached('0.16.0', '0.16.0-beta.3')).toBe(true);
    expect(installReached('0.16.0-beta.3', '0.16.0')).toBe(false);
  });
  test('MMP dominates prerelease', () => {
    expect(installReached('0.17.0-beta.1', '0.16.0-beta.3')).toBe(true);
    expect(installReached('0.15.9', '0.16.0-beta.1')).toBe(false);
    expect(installReached('1.0.0', '0.16.0')).toBe(true);
  });
  test('unparseable input → true (conservative: assume success, never cry wolf)', () => {
    expect(installReached('garbage', '0.16.0-beta.3')).toBe(true);
    expect(installReached('0.16.0-beta.3', 'garbage')).toBe(true);
  });
  test('non-numeric prerelease identifiers compare in ASCII order', () => {
    expect(installReached('1.0.0-beta', '1.0.0-alpha')).toBe(true);
    expect(installReached('1.0.0-alpha', '1.0.0-beta')).toBe(false);
  });
  test('a numeric identifier ranks below a non-numeric one (semver §11.4.3)', () => {
    expect(installReached('1.0.0-alpha', '1.0.0-1')).toBe(true);
    expect(installReached('1.0.0-1', '1.0.0-alpha')).toBe(false);
  });
  test('length tie-break: more identifiers outrank fewer when all preceding are equal', () => {
    expect(installReached('1.0.0-beta.1', '1.0.0-beta')).toBe(true);
    expect(installReached('1.0.0-beta', '1.0.0-beta.1')).toBe(false);
  });
});

describe('versionAtLeast (MMP compare)', () => {
  test('equal versions → true', () => {
    expect(versionAtLeast('0.4.1', '0.4.1')).toBe(true);
    expect(versionAtLeast('1.0.0', '1.0.0')).toBe(true);
  });

  test('running ahead in major / minor / patch → true', () => {
    expect(versionAtLeast('1.0.0', '0.9.9')).toBe(true);
    expect(versionAtLeast('0.5.0', '0.4.99')).toBe(true);
    expect(versionAtLeast('0.4.2', '0.4.1')).toBe(true);
  });

  test('running behind in major / minor / patch → false', () => {
    expect(versionAtLeast('0.9.9', '1.0.0')).toBe(false);
    expect(versionAtLeast('0.4.99', '0.5.0')).toBe(false);
    expect(versionAtLeast('0.4.1', '0.4.2')).toBe(false);
  });

  test('prerelease and build suffixes are dropped (MMP-only comparison)', () => {
    expect(versionAtLeast('0.4.1', '0.4.1-beta.5')).toBe(true);
    expect(versionAtLeast('0.4.1-beta.5', '0.4.1')).toBe(true);
    expect(versionAtLeast('0.4.1+build.42', '0.4.1')).toBe(true);
    expect(versionAtLeast('0.4.2-beta.1', '0.4.1')).toBe(true);
  });

  test('malformed input → false (conservative: keep gate armed on garbage)', () => {
    expect(versionAtLeast('', '0.4.1')).toBe(false);
    expect(versionAtLeast('0.4.1', '')).toBe(false);
    expect(versionAtLeast('not-a-version', '0.4.1')).toBe(false);
    expect(versionAtLeast('0.4.1', 'not-a-version')).toBe(false);
    expect(versionAtLeast('0.4', '0.4.1')).toBe(false);
    expect(versionAtLeast(null as unknown as string, '0.4.1')).toBe(false);
    expect(versionAtLeast('0.4.1', undefined as unknown as string)).toBe(false);
  });
});

describe('multi-window delivery: relaunch banner and "updated to" notice both reach every window', () => {
  test('manual check started and settled phases reach every open window', async () => {
    const { rig } = makeRig({ extraWindowCount: 2 });
    expect(rig.windows).toHaveLength(3);
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-not-available', { version: '0.3.1' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const win of rig.windows) {
      const phases = win
        .filter((entry) => entry.channel === 'ok:update:manual-check')
        .map((entry) => (entry.payload as { phase: 'started' | 'settled' }).phase);
      expect(phases).toEqual(['started', 'settled']);
    }
  });

  test('ok:update:downloaded (relaunch banner) reaches every open window', () => {
    const { rig } = makeRig({ extraWindowCount: 2 });
    expect(rig.windows).toHaveLength(3);
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    for (const win of rig.windows) {
      const toastA = win.filter((c) => c.channel === 'ok:update:downloaded');
      expect(toastA).toHaveLength(1);
      expect(toastA[0]?.payload).toEqual({ version: '0.3.2' });
    }
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.dispatches.filter((d) => d === 'update-downloaded-toast-a')).toHaveLength(1);
  });

  test('no getAllWindows wired (default fixture) → relaunch banner falls back to the primary window', () => {
    const { rig } = makeRig();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.windows).toHaveLength(1);
    expect(rig.windows[0]?.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
  });

  test('ok:update:whats-new ("Updated to Version X") reaches every open window', () => {
    const { rig } = makeRig({
      lastSeenVersion: '0.3.0',
      appVersion: '0.3.1',
      extraWindowCount: 2,
    });
    expect(rig.windows).toHaveLength(3);
    for (const win of rig.windows) {
      const whatsNew = win.filter((c) => c.channel === 'ok:update:whats-new');
      expect(whatsNew).toHaveLength(1);
      expect(whatsNew[0]?.payload).toMatchObject({ version: '0.3.1' });
    }
    expect(rig.dispatches.filter((d) => d === 'whats-new-toast-b')).toHaveLength(1);
  });

  test('dedup holds across the fan-out — re-fired update-downloaded for the same version is not re-broadcast to any window', () => {
    const { rig } = makeRig({ extraWindowCount: 1 });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
    }
    expect(rig.dispatches).toContain('update-downloaded-deduped' as DispatchKind);
  });
});

describe('release-notes cross-window dismiss + late-window delivery', () => {
  test('whats-new-dismiss re-broadcasts ok:update:whats-new-dismissed to every window', () => {
    const { rig } = makeRig({ extraWindowCount: 2 });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'whats-new-dismiss', version: '0.3.1' });
    for (const win of rig.windows) {
      const dismissed = win.filter((c) => c.channel === 'ok:update:whats-new-dismissed');
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0]?.payload).toEqual({ version: '0.3.1' });
    }
    expect(rig.dispatches).toContain('whats-new-dismiss-broadcast' as DispatchKind);
  });

  test('getActiveWhatsNew returns the live notice within its window', () => {
    const { handle } = makeRig({ lastSeenVersion: '0.3.0', appVersion: '0.3.1' });
    expect(handle.getActiveWhatsNew()).toMatchObject({ version: '0.3.1' });
  });

  test('getActiveWhatsNew returns null once the live window elapses', () => {
    const { rig, handle } = makeRig({ lastSeenVersion: '0.3.0', appVersion: '0.3.1' });
    expect(handle.getActiveWhatsNew()).not.toBeNull();
    rig.now = new Date(rig.now.getTime() + 60_001);
    expect(handle.getActiveWhatsNew()).toBeNull();
  });

  test('getActiveWhatsNew returns null after the notice is dismissed', () => {
    const { rig, handle } = makeRig({ lastSeenVersion: '0.3.0', appVersion: '0.3.1' });
    expect(handle.getActiveWhatsNew()).not.toBeNull();
    rig.ipc.invoke('ok:update:dispatch', { kind: 'whats-new-dismiss', version: '0.3.1' });
    expect(handle.getActiveWhatsNew()).toBeNull();
  });

  test('a stale dismiss for an older version leaves a newer live notice intact', () => {
    const { rig, handle } = makeRig({ lastSeenVersion: '0.3.0', appVersion: '0.3.1' });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'whats-new-dismiss', version: '0.3.0' });
    expect(handle.getActiveWhatsNew()).toMatchObject({ version: '0.3.1' });
  });
});

describe('periodic check singleton + jitter (AC10, D10)', () => {
  test('registers a check deadline and exactly one periodic timer after the first launch check resolves', async () => {
    const { rig } = makeRig();
    await rig.updater.checkForUpdates();
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.clock.setTimeout).toHaveBeenCalledTimes(2);
    expect(rig.clock.setTimeout.mock.calls.map(([, ms]) => ms)).toEqual([
      UPDATE_CHECK_DEADLINE_MS,
      UPDATE_CHECK_INTERVAL_MS,
    ]);
    expect(rig.clock.clearTimeout).toHaveBeenCalledWith(
      rig.clock.setTimeout.mock.results[0]?.value,
    );
    expect(rig.clock.lastMs).toBe(UPDATE_CHECK_INTERVAL_MS);
  });

  test('scheduled delay = UPDATE_CHECK_INTERVAL_MS + floor(random() * UPDATE_CHECK_JITTER_MS)', async () => {
    const half = makeRig({ random: () => 0.5 });
    await half.rig.updater.checkForUpdates();
    await Promise.resolve();
    await Promise.resolve();
    expect(half.rig.clock.lastMs).toBe(
      UPDATE_CHECK_INTERVAL_MS + Math.floor(0.5 * UPDATE_CHECK_JITTER_MS),
    );
    expect(half.rig.clock.lastMs).toBeGreaterThan(UPDATE_CHECK_INTERVAL_MS);

    const top = makeRig({ random: () => 0.999_999 });
    await top.rig.updater.checkForUpdates();
    await Promise.resolve();
    await Promise.resolve();
    expect(top.rig.clock.lastMs).toBeGreaterThanOrEqual(UPDATE_CHECK_INTERVAL_MS);
    expect(top.rig.clock.lastMs).toBeLessThan(UPDATE_CHECK_INTERVAL_MS + UPDATE_CHECK_JITTER_MS);
  });

  test('jitter is re-drawn on every fire (no fleet lockstep)', async () => {
    const values = [0, 0.25, 0.75, 0.5];
    let i = 0;
    const { rig } = makeRig({ random: () => values[i++ % values.length] ?? 0 });
    await rig.updater.checkForUpdates();
    await Promise.resolve();
    await Promise.resolve();
    const observed: Array<number | null> = [rig.clock.lastMs];
    for (let tick = 0; tick < 3; tick++) {
      rig.clock.fireLast();
      observed.push(rig.clock.lastMs);
    }
    expect(observed).toEqual([
      UPDATE_CHECK_INTERVAL_MS + Math.floor(0 * UPDATE_CHECK_JITTER_MS),
      UPDATE_CHECK_INTERVAL_MS + Math.floor(0.25 * UPDATE_CHECK_JITTER_MS),
      UPDATE_CHECK_INTERVAL_MS + Math.floor(0.75 * UPDATE_CHECK_JITTER_MS),
      UPDATE_CHECK_INTERVAL_MS + Math.floor(0.5 * UPDATE_CHECK_JITTER_MS),
    ]);
    expect(rig.clock.setTimeout).toHaveBeenCalledTimes(6);
    expect(
      rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_DEADLINE_MS),
    ).toHaveLength(2);
    expect(
      rig.clock.setTimeout.mock.calls
        .filter(([, ms]) => ms !== UPDATE_CHECK_DEADLINE_MS)
        .map(([, ms]) => ms),
    ).toEqual(observed);
  });

  test('timer callback calls checkForUpdates and re-arms', async () => {
    const { rig } = makeRig();
    await rig.updater.checkForUpdates();
    await Promise.resolve();
    await Promise.resolve();
    rig.updater.checkForUpdates.mockClear();
    rig.clock.setTimeout.mockClear();
    fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.clock.setTimeout).toHaveBeenCalledTimes(2);
    expect(rig.clock.setTimeout.mock.calls.map(([, ms]) => ms)).toEqual([
      UPDATE_CHECK_DEADLINE_MS,
      UPDATE_CHECK_INTERVAL_MS,
    ]);
  });

  test('destroy() clears the pending timer', async () => {
    const { rig, handle } = makeRig();
    await rig.updater.checkForUpdates();
    await Promise.resolve();
    await Promise.resolve();
    handle.destroy();
    expect(rig.clock.clearTimeout).toHaveBeenCalled();
  });

  test('UPDATE_CHECK_INTERVAL_MS is the hourly cadence; jitter is a small fraction of it', () => {
    expect(UPDATE_CHECK_DEADLINE_MS).toBe(90_000);
    expect(UPDATE_CHECK_DEADLINE_MS).toBeLessThan(MANUAL_CHECK_WATCHDOG_MS);
    expect(UPDATE_CHECK_DEADLINE_MS).toBeLessThan(UPDATE_CHECK_INTERVAL_MS);
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(60 * 60 * 1000);
    expect(UPDATE_CHECK_JITTER_MS).toBe(5 * 60 * 1000);
    expect(UPDATE_CHECK_JITTER_MS).toBeLessThan(UPDATE_CHECK_INTERVAL_MS);
  });

  test('first-launch check rejection still registers the periodic timer', async () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    let state: AppState = emptyState();
    updater.checkForUpdates = vi.fn(() =>
      Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED')),
    );
    const primaryWindow = makeFakeWindow(captured);
    const logger = {
      info: vi.fn(() => {}),
      warn: vi.fn(() => {}),
      error: vi.fn(() => {}),
      debug: vi.fn(() => {}),
    };
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      random: () => 0,
      logger,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(clock.setTimeout).toHaveBeenCalledTimes(2);
    expect(clock.setTimeout.mock.calls.map(([, ms]) => ms)).toEqual([
      UPDATE_CHECK_DEADLINE_MS,
      UPDATE_CHECK_INTERVAL_MS,
    ]);
    expect(clock.lastMs).toBe(UPDATE_CHECK_INTERVAL_MS);
    expect(logger.debug).toHaveBeenCalled();
  });
});

describe('relaunch-now dispatch (AC18)', () => {
  test('registers the single ok:update:dispatch handler on startup', () => {
    const { rig } = makeRig();
    expect(rig.ipc.handlers.has('ok:update:dispatch')).toBe(true);
  });

  test('handler invocation WITH versionPendingInstall calls autoUpdater.quitAndInstall', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.dispatches).toContain('relaunch-now' as DispatchKind);
  });

  test('handler invocation WITHOUT versionPendingInstall is ignored (Finding #5 guard)', () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.dispatches).not.toContain('relaunch-now' as DispatchKind);
    expect(rig.logger.warn).toHaveBeenCalled();
  });

  test('broadcasts ok:update:relaunching to EVERY open window so all swap in lockstep', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      extraWindowCount: 2,
    });
    expect(rig.windows).toHaveLength(3);
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    for (const win of rig.windows) {
      const relaunching = win.filter((c) => c.channel === 'ok:update:relaunching');
      expect(relaunching).toHaveLength(1);
      expect(relaunching[0]?.payload).toEqual({ version: '0.3.2' });
    }
    expect(rig.dispatches.filter((d) => d === 'relaunching-broadcast')).toHaveLength(1);
  });

  test('quitAndInstall throw → state restored + every window re-armed via ok:update:downloaded + invoke rejects', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      extraWindowCount: 2,
    });
    rig.updater.quitAndInstall = vi.fn(() => {
      throw new Error('SQRLInstallerErrorDomain Code=-9');
    });
    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow('SQRLInstallerErrorDomain Code=-9');
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:relaunching')).toHaveLength(1);
      const reArm = win.filter((c) => c.channel === 'ok:update:downloaded');
      expect(reArm).toHaveLength(1);
      expect(reArm[0]?.payload).toEqual({ version: '0.3.2' });
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({
        version: '0.3.2',
        message: 'SQRLInstallerErrorDomain Code=-9',
      });
    }
    expect(rig.dispatches).toContain('relaunch-failed-rearm' as DispatchKind);
    rig.updater.quitAndInstall = vi.fn(() => {});
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('does NOT broadcast ok:update:relaunching when nothing is pending (gated)', () => {
    const { rig } = makeRig({ versionPendingInstall: null, extraWindowCount: 2 });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:relaunching')).toHaveLength(0);
    }
    expect(rig.dispatches).not.toContain('relaunching-broadcast' as DispatchKind);
  });

  test('broadcasts ok:update:relaunching BEFORE the prepareForRelaunch teardown runs', async () => {
    const captured: CapturedSend[] = [];
    const ipc = makeFakeIpc();
    let state: AppState = { ...emptyState(), versionPendingInstall: '0.3.2' };
    let relaunchingSeenAtTeardown = -1;
    const win = makeFakeWindow(captured);
    const updater = new FakeUpdater();
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => win,
      getAllWindows: () => [win],
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      prepareForRelaunch: async () => {
        relaunchingSeenAtTeardown = captured.filter(
          (c) => c.channel === 'ok:update:relaunching',
        ).length;
      },
      clock: makeFakeClock(),
      now: () => new Date(),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    updater.emit('update-downloaded', { version: '0.3.2' });
    await ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(relaunchingSeenAtTeardown).toBe(1);
  });

  test('destroy() removes the ok:update:dispatch handler', () => {
    const { rig, handle } = makeRig();
    handle.destroy();
    expect(rig.ipc.handlers.has('ok:update:dispatch')).toBe(false);
  });

  test('teardown and survivor sweep fire before quitAndInstall in that order', async () => {
    const calls: string[] = [];
    const updater = new FakeUpdater();
    updater.quitAndInstall = vi.fn(() => {
      calls.push('quitAndInstall');
    });
    const ipc = makeFakeIpc();
    const captured: CapturedSend[] = [];
    let state: AppState = { ...emptyState(), versionPendingInstall: '0.3.2' };
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => makeFakeWindow(captured),
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      prepareForRelaunch: async () => {
        calls.push('prepareForRelaunch');
      },
      sweepUpdateSurvivors: () => {
        calls.push('sweepUpdateSurvivors');
      },
      clock: makeFakeClock(),
      now: () => new Date(),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    updater.emit('update-downloaded', { version: '0.3.2' });
    await ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(calls).toEqual(['prepareForRelaunch', 'sweepUpdateSurvivors', 'quitAndInstall']);
  });

  test('prepareForRelaunch does NOT fire when versionPendingInstall is null', () => {
    const prepareForRelaunch = vi.fn(() => {});
    const { rig } = makeRig({ versionPendingInstall: null, prepareForRelaunch });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(prepareForRelaunch).not.toHaveBeenCalled();
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  test.for(['darwin', 'win32', 'linux'] as const)(
    'a Cloud recovery hold blocks installation on %s and preserves a retryable update',
    async (platform) => {
      let held = true;
      const { rig } = makeRig({
        platform,
        versionPendingInstall: '0.3.2',
        stagedInSession: '0.3.2',
        prepareForInstall: async () => (held ? 'cloud-recovery-held' : undefined),
      });
      await expect(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })).resolves.toEqual(
        { kind: 'relaunch-now', ok: false, reason: 'cloud-recovery-held' },
      );
      expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
      expect(rig.state.versionPendingInstall).toBe('0.3.2');
      expect(rig.captured).toContainEqual({
        channel: 'ok:update:relaunch-failed',
        payload: { version: '0.3.2', reason: 'cloud-recovery-held' },
      });
      held = false;
      await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
      expect(rig.updater.quitAndInstall).toHaveBeenCalledOnce();
    },
  );

  test('incomplete Cloud shutdown blocks installation without clearing the pending update', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      prepareForInstall: async () => 'cloud-drain-incomplete',
    });
    await expect(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })).resolves.toEqual({
      kind: 'relaunch-now',
      ok: false,
      reason: 'cloud-drain-incomplete',
    });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
  });

  test('a new staged version arriving during Cloud preparation is preserved without installing the old offer', async () => {
    const entered = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<'cloud-recovery-held' | undefined>();
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      prepareForInstall: async () => {
        entered.resolve();
        return prepared.promise;
      },
    });
    const installing = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await entered.promise;
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    prepared.resolve('cloud-recovery-held');
    await installing;
    expect(rig.state.versionPendingInstall).toBe('0.3.3');
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  test('prepareForRelaunch throw does NOT block quitAndInstall', async () => {
    const prepareForRelaunch = vi.fn(() => {
      throw new Error('teardown bug');
    });
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      prepareForRelaunch,
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(prepareForRelaunch).toHaveBeenCalledTimes(1);
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.logger.warn).toHaveBeenCalled();
  });

  test('survivor sweep throw does NOT block quitAndInstall', async () => {
    const sweepUpdateSurvivors = vi.fn(() => {
      throw new Error('process query failed');
    });
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      sweepUpdateSurvivors,
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(sweepUpdateSurvivors).toHaveBeenCalledTimes(1);
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.logger.warn).toHaveBeenCalled();
  });

  test('incomplete survivor sweep is observable and does NOT block quitAndInstall', async () => {
    const sweepUpdateSurvivors = vi.fn(() => ({
      candidateCount: 2,
      terminatedCount: 0,
      failedCount: 0,
      scanFailed: false,
      revalidationFailed: true,
    }));
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      sweepUpdateSurvivors,
    });

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'update survivor sweep incomplete — proceeding to quitAndInstall anyway',
      { result: expect.objectContaining({ revalidationFailed: true }) },
    );
  });
});

describe('async relaunch failure — error event + no-quit watchdog', () => {
  test.each([
    { platform: 'darwin' as const, ms: MACOS_RELAUNCH_WATCHDOG_MS },
    { platform: 'win32' as const, ms: RELAUNCH_WATCHDOG_MS },
  ])(
    'clean quitAndInstall return arms the $platform watchdog (packaged)',
    async ({ platform, ms }) => {
      const { rig } = makeRig({
        versionPendingInstall: '0.3.2',
        stagedInSession: '0.3.2',
        platform,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(rig.clock.lastMs).toBe(UPDATE_CHECK_INTERVAL_MS);
      await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
      expect(rig.clock.lastMs).toBe(ms);
      expect(rig.clock.lastCallback).not.toBeNull();
    },
  );

  test('watchdog fire → state restored + every window re-armed + relaunch-failed broadcast', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      extraWindowCount: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.clock.lastMs).toBe(UPDATE_CHECK_INTERVAL_MS);
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.state.versionPendingInstall).toBeNull();
    fireTimerFor(rig.clock, MACOS_RELAUNCH_WATCHDOG_MS);
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({
        version: '0.3.2',
        message: 'the update timed out',
      });
    }
    expect(rig.dispatches.filter((d) => d === 'relaunch-watchdog-fired')).toHaveLength(1);
  });

  test('updater error while in flight → fast fail with the error detail, watchdog cleared', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      extraWindowCount: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.clock.lastMs).toBe(UPDATE_CHECK_INTERVAL_MS);
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.updater.emit('error', new Error('ShipIt swap failed'));
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    for (const win of rig.windows) {
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({ version: '0.3.2', message: 'ShipIt swap failed' });
    }
    expect(rig.dispatches.filter((d) => d === 'relaunch-error-event')).toHaveLength(1);
    expect(rig.dispatches.filter((d) => d === 'error-unclassified')).toHaveLength(1);
    expect(rig.clock.lastCallback).toBeNull();
    expect(rig.dispatches).not.toContain('relaunch-watchdog-fired' as DispatchKind);
  });

  test('error dispatched SYNCHRONOUSLY inside quitAndInstall (Linux pkexec cancel) fast-fails with the real cause, not the watchdog timeout', async () => {
    const { rig } = makeRig({
      platform: 'linux',
      versionPendingInstall: '0.3.2',
      extraWindowCount: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.clock.lastMs).toBe(UPDATE_CHECK_INTERVAL_MS);
    rig.updater.quitAndInstall = vi.fn(() => {
      rig.updater.emit('error', new Error('pkexec: authorization could not be obtained'));
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    for (const win of rig.windows) {
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({
        version: '0.3.2',
        message: 'pkexec: authorization could not be obtained',
      });
    }
    expect(rig.dispatches.filter((d) => d === 'relaunch-error-event')).toHaveLength(1);
    expect(rig.clock.lastCallback).toBeNull();
    expect(rig.dispatches).not.toContain('relaunch-watchdog-fired' as DispatchKind);
  });

  test('CLASSIFIED error while in flight → additive error-classified + relaunch-error-event', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    await Promise.resolve();
    await Promise.resolve();
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.updater.emit('error', Object.assign(new Error('HTTP 500'), { code: 'HTTP_ERROR_500' }));
    expect(rig.dispatches).toContain('error-classified' as DispatchKind);
    expect(rig.dispatches.filter((d) => d === 'relaunch-error-event')).toHaveLength(1);
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(1);
  });

  test('in-flight error with EMPTY message → fallback detail on the failure notice', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    await Promise.resolve();
    await Promise.resolve();
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.updater.emit('error', new Error(''));
    const failed = rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.payload).toEqual({
      version: '0.3.2',
      message: 'update error during relaunch',
    });
  });

  test('updater error AFTER the watchdog already fired → no second relaunch-failed broadcast', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      extraWindowCount: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.clock.lastMs).toBe(UPDATE_CHECK_INTERVAL_MS);
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    fireTimerFor(rig.clock, MACOS_RELAUNCH_WATCHDOG_MS);
    rig.updater.emit('error', new Error('ShipIt swap failed (late)'));
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    for (const win of rig.windows) {
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({
        version: '0.3.2',
        message: 'the update timed out',
      });
      expect(win.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
    }
    expect(rig.dispatches.filter((d) => d === 'relaunch-watchdog-fired')).toHaveLength(1);
    expect(rig.dispatches).not.toContain('relaunch-error-event' as DispatchKind);
  });

  test('restore-persist failure inside failRelaunch → relaunch-failed still broadcasts, re-arm skipped', async () => {
    const captured: CapturedSend[] = [];
    const win = makeFakeWindow(captured);
    const clock = makeFakeClock();
    let state: AppState = { ...emptyState(), versionPendingInstall: '0.3.2' };
    let failWrites = false;
    const ipc = makeFakeIpc();
    const updater = new FakeUpdater();
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        if (failWrites) throw new Error('disk full');
        state = next;
      },
      getPrimaryWindow: () => win,
      getAllWindows: () => [win],
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      platform: 'darwin',
      clock,
      now: () => new Date(),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    updater.emit('update-downloaded', { version: '0.3.2' });
    await Promise.resolve();
    await Promise.resolve();
    await ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    failWrites = true;
    fireTimerFor(clock, MACOS_RELAUNCH_WATCHDOG_MS);
    expect(state.versionPendingInstall).toBeNull();
    expect(captured.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(0);
    const failed = captured.filter((c) => c.channel === 'ok:update:relaunch-failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.payload).toEqual({
      version: '0.3.2',
      message: 'the update timed out',
      dismissPending: true,
    });
  });

  test('updater error with NO relaunch in flight → no relaunch-failed broadcast (normal error path)', () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    rig.updater.emit('error', new Error('routine check failure'));
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
  });

  test('watchdog NOT armed when isPackaged=false (dev quitAndInstall no-op is not a failure)', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      isPackaged: false,
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.clock.lastCallback).toBeNull();
    rig.updater.emit('error', new Error('dev error'));
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
  });

  test('destroy() clears the armed watchdog', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.clock.lastMs).toBe(UPDATE_CHECK_INTERVAL_MS);
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.clock.lastCallback).not.toBeNull();
    handle.destroy();
    expect(rig.clock.lastCallback).toBeNull();
  });
});

describe('check-now dispatch', () => {
  test('handler invocation calls updater.checkForUpdates', async () => {
    const { rig } = makeRig();
    await Promise.resolve();
    rig.updater.checkForUpdates.mockClear();
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test('a second invocation while pending re-acknowledges without starting another check', async () => {
    const { rig } = makeRig();
    await Promise.resolve();
    rig.updater.checkForUpdates = vi.fn(() => new Promise(() => {}));
    rig.updater.checkForUpdates.mockClear();

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });

    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(manualCheckPhases(rig)).toEqual(['started', 'started']);
    expect(rig.dispatches.filter((kind) => kind === 'check-now-already-pending')).toEqual([
      'check-now-already-pending',
    ]);
    expect(rig.logger.info).toHaveBeenCalledWith('check-now already pending, re-acknowledged');
  });

  test('handler invocation does NOT gate on versionPendingInstall', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    await Promise.resolve();
    rig.updater.checkForUpdates.mockClear();
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test('checkForUpdatesNow handle method calls updater.checkForUpdates', async () => {
    const { rig, handle } = makeRig();
    await Promise.resolve();
    rig.updater.checkForUpdates.mockClear();
    void handle.checkForUpdatesNow();
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test('rejection from updater.checkForUpdates is swallowed in IPC path', async () => {
    const { rig } = makeRig();
    await Promise.resolve();
    rig.updater.checkForUpdates = vi.fn(() => Promise.reject(new Error('network down')));
    expect(() => rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' })).not.toThrow();
  });
});

describe('check-now → showCheckNowResult feedback dispatch', () => {
  test.each(['update-available', 'update-not-available'] as const)(
    'a verdict arriving after the deadline but before the watchdog still settles the manual check: %s',
    async (event) => {
      const showCheckNowResult = vi.fn(() => {});
      const pending = Promise.withResolvers<undefined>();
      const { rig } = makeRig({
        appVersion: '0.4.0',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        showCheckNowResult,
        updaterSetup: (updater) => {
          updater.checkForUpdates = vi.fn(() => pending.promise);
        },
      });
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS);
      fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
      expect(showCheckNowResult).not.toHaveBeenCalled();
      expect(manualCheckPhases(rig)).toEqual(['started']);
      rig.updater.emit(event, { version: '0.5.0' });
      expect(showCheckNowResult).toHaveBeenCalledExactlyOnceWith(
        event === 'update-available'
          ? {
              kind: 'available',
              currentVersion: '0.4.0',
              latestVersion: '0.5.0',
              download: 'background',
            }
          : { kind: 'not-available', currentVersion: '0.4.0' },
      );
      expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
      expect(() => fireTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS)).toThrow();
      expect(rig.dispatches).not.toContain('check-now-watchdog-fired');
      pending.resolve(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(showCheckNowResult).toHaveBeenCalledTimes(1);
      expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(
        event === 'update-available' ? 1 : 0,
      );
      expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    },
  );

  test.each(['update-available', 'update-not-available'] as const)(
    'a verdict arriving after the watchdog neither re-dispatches a dialog nor blocks the download: %s',
    async (event) => {
      const showCheckNowResult = vi.fn(() => {});
      const pending = Promise.withResolvers<undefined>();
      const { rig } = makeRig({
        appVersion: '0.4.0',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        showCheckNowResult,
        updaterSetup: (updater) => {
          updater.checkForUpdates = vi.fn(() => pending.promise);
        },
      });
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS);
      fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
      expect(showCheckNowResult).not.toHaveBeenCalled();
      expect(manualCheckPhases(rig)).toEqual(['started']);
      rig.now = new Date(rig.now.getTime() + MANUAL_CHECK_WATCHDOG_MS - UPDATE_CHECK_DEADLINE_MS);
      fireTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS);
      expect(showCheckNowResult).toHaveBeenCalledExactlyOnceWith({
        kind: 'error',
        message: MANUAL_CHECK_TIMED_OUT_MESSAGE,
      });
      expect(rig.dispatches).toContain('check-now-watchdog-fired');
      expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
      rig.updater.emit(event, { version: '0.5.0' });
      pending.resolve(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(showCheckNowResult).toHaveBeenCalledTimes(1);
      expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
      expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(
        event === 'update-available' ? 1 : 0,
      );
      expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    },
  );

  test.each(['deadline', 'reuse'] as const)(
    'a hung launch check starts scheduling and reaches the stuck hint from %s',
    (path) => {
      const nowAt = new Date('2026-04-21T12:00:00.000Z');
      const lastSuccessfulCheckAt = new Date(
        nowAt.getTime() -
          STUCK_HINT_THRESHOLD_MS +
          (path === 'deadline' ? -1 : UPDATE_CHECK_DEADLINE_MS + 1),
      ).toISOString();
      const { rig } = makeRig({
        appVersion: '0.4.0',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        nowAt,
        lastSuccessfulCheckAt,
        stuckHintShown: false,
        updaterSetup: (updater) => {
          updater.checkForUpdates = vi.fn(() => new Promise(() => {}));
        },
      });
      expect(
        rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_INTERVAL_MS),
      ).toHaveLength(0);
      rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS);
      fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
      expect(
        rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_INTERVAL_MS),
      ).toHaveLength(1);
      expect(() => fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS)).toThrow();
      if (path === 'reuse') {
        expect(rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint')).toHaveLength(0);
        expect(rig.state.stuckHintShown).toBe(false);
        rig.now = new Date(rig.now.getTime() + 2);
        rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      }
      expect(rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint')).toEqual([
        { channel: 'ok:update:stuck-hint', payload: { downloadUrl: STUCK_HINT_DOWNLOAD_URL } },
      ]);
      expect(rig.state.stuckHintShown).toBe(true);
      expect(rig.dispatches.filter((kind) => kind === 'stuck-hint-toast-c')).toHaveLength(1);
      rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_INTERVAL_MS);
      fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
      expect(
        rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_INTERVAL_MS),
      ).toHaveLength(2);
      rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_INTERVAL_MS);
      fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
      expect(
        rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_INTERVAL_MS),
      ).toHaveLength(3);
      expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint')).toHaveLength(1);
    },
  );

  test('a Cloud build whose check hangs points its stuck hint and wedged verdict at the Cloud download', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.81.5-cloud.1343',
      buildChannel: 'cloud',
      manualDownloadUrl: manualDownloadUrl(DESKTOP_VARIANTS.cloud, 'darwin'),
      lastSuccessfulCheckAt: '2026-01-01T00:00:00.000Z',
      stuckHintShown: false,
      showCheckNowResult,
      updaterSetup: (updater) => {
        updater.checkForUpdates = vi.fn(() => new Promise(() => {}));
      },
    });
    rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS);
    fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint')).toEqual([
      {
        channel: 'ok:update:stuck-hint',
        payload: { downloadUrl: 'https://openknowledge.ai/download/cloud' },
      },
    ]);
    expect(showCheckNowResult).toHaveBeenCalledExactlyOnceWith({
      kind: 'error',
      message: expect.stringContaining(
        'download the latest build from https://openknowledge.ai/download/cloud.',
      ),
    });
  });

  test('a timed-out background proxy check settles later manual checks without redispatching', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
    });
    await Promise.resolve();
    rig.updater.checkForUpdates.mockClear();
    rig.updater.checkForUpdates.mockImplementation(() => new Promise(() => {}));
    rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_INTERVAL_MS);
    fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
    rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS);
    fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
    expect(rig.logger.warn).toHaveBeenCalledWith('update check exceeded its deadline', {
      ms: UPDATE_CHECK_DEADLINE_MS,
      ageMs: UPDATE_CHECK_DEADLINE_MS,
      menuCheckPending: false,
      fallbackRetryPending: false,
      usingProxyFeed: true,
      proxyFallbackTried: false,
    });
    expect(showCheckNowResult).not.toHaveBeenCalled();
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'error',
      message: UPDATE_CHECK_WEDGED_MESSAGE,
    });
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    const intervalRegistrations = rig.clock.setTimeout.mock.calls.filter(
      ([, ms]) => ms === UPDATE_CHECK_INTERVAL_MS,
    ).length;
    expect(intervalRegistrations).toBe(2);
    rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_INTERVAL_MS);
    fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
    expect(
      rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_INTERVAL_MS),
    ).toHaveLength(intervalRegistrations + 1);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'check already in flight, reusing the pending promise',
      {
        ageMs: UPDATE_CHECK_DEADLINE_MS + UPDATE_CHECK_INTERVAL_MS,
        timedOut: true,
        menuCheckPending: false,
        fallbackRetryPending: false,
        usingProxyFeed: true,
        proxyFallbackTried: false,
      },
    );
  });

  test.each(['deadline', 'destroy'] as const)(
    'a pending initial proxy check handles %s',
    async (outcome) => {
      const showCheckNowResult = vi.fn(() => {});
      const pending = Promise.withResolvers<undefined>();
      const { rig, handle } = makeRig({
        appVersion: '0.4.0',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        showCheckNowResult,
        updaterSetup: (updater) => {
          updater.checkForUpdates = vi.fn(() => {
            const feed = updater.setFeedURL.mock.calls.at(-1)?.[0];
            if (typeof feed === 'object' && feed.provider === 'generic') return pending.promise;
            throw new Error('unexpected updater feed');
          });
        },
      });
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      expect(showCheckNowResult).not.toHaveBeenCalled();
      rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS);
      if (outcome === 'destroy') {
        const deadlineIndex = rig.clock.setTimeout.mock.calls.findLastIndex(
          ([, ms]) => ms === UPDATE_CHECK_DEADLINE_MS,
        );
        const deadlineHandle = rig.clock.setTimeout.mock.results[deadlineIndex]?.value;
        handle.destroy();
        expect(rig.clock.clearTimeout).toHaveBeenCalledWith(deadlineHandle);
        for (const log of Object.values(rig.logger)) log.mockClear();
        expect(() => fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS)).toThrow();
        expect(showCheckNowResult).not.toHaveBeenCalled();
        for (const log of Object.values(rig.logger)) expect(log).not.toHaveBeenCalled();
        expect(() => handle.destroy()).not.toThrow();
        for (const log of Object.values(rig.logger)) expect(log).not.toHaveBeenCalled();
        pending.reject(Object.assign(new Error('proxy unavailable'), { code: 'HTTP_ERROR_503' }));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(showCheckNowResult).not.toHaveBeenCalled();
        expect(() => fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toThrow();
      } else {
        fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
        expect(showCheckNowResult).not.toHaveBeenCalled();
        expect(manualCheckPhases(rig)).toEqual(['started']);
        expect(rig.logger.warn).toHaveBeenCalledWith('update check exceeded its deadline', {
          ms: UPDATE_CHECK_DEADLINE_MS,
          ageMs: UPDATE_CHECK_DEADLINE_MS,
          menuCheckPending: true,
          fallbackRetryPending: false,
          usingProxyFeed: true,
          proxyFallbackTried: false,
        });
        rig.now = new Date(rig.now.getTime() + MANUAL_CHECK_WATCHDOG_MS - UPDATE_CHECK_DEADLINE_MS);
        fireTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS);
        expect(showCheckNowResult).toHaveBeenCalledExactlyOnceWith({
          kind: 'error',
          message: MANUAL_CHECK_TIMED_OUT_MESSAGE,
        });
        expect(rig.dispatches).toContain('check-now-watchdog-fired');
        expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
      }
      expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(rig.updater.setFeedURL).not.toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'github' }),
      );
      if (outcome === 'deadline') {
        pending.resolve(undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(showCheckNowResult).toHaveBeenCalledTimes(1);
      }
    },
  );

  test.each([
    { code: 'HTTP_ERROR_503', kind: 'error' },
    { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND', kind: 'not-available' },
  ])(
    'a beta proxy-class failure reports the manual check error without a GitHub retry ($code)',
    async ({ code, kind }) => {
      const showCheckNowResult = vi.fn(() => {});
      const { rig } = makeRig({
        appVersion: '0.4.0-beta.7',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['beta']) },
        showCheckNowResult,
      });
      await Promise.resolve();
      const error = Object.assign(new Error('beta proxy unavailable'), { code });
      rig.updater.checkForUpdates.mockImplementation(() =>
        rejectAfterErrorEvent(rig.updater, error),
      );
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(showCheckNowResult).toHaveBeenCalledTimes(1);
      expect(showCheckNowResult).toHaveBeenCalledWith(
        kind === 'error'
          ? { kind, message: expect.any(String) }
          : { kind, currentVersion: '0.4.0-beta.7' },
      );
      expect(rig.updater.setFeedURL).not.toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'github' }),
      );
    },
  );

  test.each([
    'reject',
    'resolve',
    'deadline',
    'destroy',
    'destroy-reject',
    'dispatch-throw',
  ] as const)(
    'a stable manual check handles a GitHub retry with no verdict event: %s',
    async (outcome) => {
      const showCheckNowResult = vi.fn(() => {});
      const { rig, handle } = makeRig({
        appVersion: '0.4.0',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        showCheckNowResult,
      });
      await Promise.resolve();
      rig.updater.checkForUpdates.mockClear();
      const retry = Promise.withResolvers<undefined>();
      const proxyError = Object.assign(new Error('proxy channel missing'), {
        code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
      });
      const retryError = Object.assign(new Error('GitHub unavailable'), { code: 'HTTP_ERROR_503' });
      rig.updater.checkForUpdates.mockImplementation(() => {
        const feed = rig.updater.setFeedURL.mock.calls.at(-1)?.[0];
        if (typeof feed === 'object' && feed.provider === 'generic') {
          return rejectAfterErrorEvent(rig.updater, proxyError);
        }
        if (typeof feed === 'object' && feed.provider === 'github') {
          if (outcome === 'dispatch-throw') throw retryError;
          return retry.promise;
        }
        throw new Error('unexpected updater feed');
      });
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (outcome === 'dispatch-throw') {
        expect(rig.logger.error).toHaveBeenCalledWith('proxy-feed fallback checkForUpdates threw', {
          cause: proxyError.code,
          err: retryError,
        });
        expect(showCheckNowResult).toHaveBeenCalledTimes(1);
        expect(showCheckNowResult).toHaveBeenCalledWith(
          buildCheckNowResultFromError(proxyError, '0.4.0'),
        );
        expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
        expect(
          rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_DEADLINE_MS),
        ).toHaveLength(2);
        return;
      }
      expect(showCheckNowResult).not.toHaveBeenCalled();
      expect(rig.logger.warn).toHaveBeenCalledWith(
        'menu check verdict deferred to the GitHub retry',
        { code: proxyError.code, err: proxyError },
      );
      const deadlineIndex = rig.clock.setTimeout.mock.calls.findLastIndex(
        ([, ms]) => ms === UPDATE_CHECK_DEADLINE_MS,
      );
      expect(deadlineIndex).toBeGreaterThanOrEqual(0);
      const deadlineHandle = rig.clock.setTimeout.mock.results[deadlineIndex]?.value;
      if (outcome === 'destroy' || outcome === 'destroy-reject') {
        handle.destroy();
        expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
        expect(rig.clock.clearTimeout).toHaveBeenCalledWith(deadlineHandle);
        expect(() => fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS)).toThrow();
        for (const log of Object.values(rig.logger)) log.mockClear();
        if (outcome === 'destroy-reject') retry.reject(retryError);
        else retry.resolve(undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(showCheckNowResult).not.toHaveBeenCalled();
        for (const log of Object.values(rig.logger)) expect(log).not.toHaveBeenCalled();
        expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
        return;
      }
      if (outcome === 'reject') retry.reject(retryError);
      else if (outcome === 'resolve') retry.resolve(undefined);
      else {
        const reuseLogsBeforeClick = rig.logger.info.mock.calls.filter(
          ([message]) => message === 'check already in flight, reusing the pending promise',
        ).length;
        rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
        expect(showCheckNowResult).not.toHaveBeenCalled();
        expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
        expect(rig.dispatches).toContain('check-now-already-pending');
        expect(
          rig.logger.info.mock.calls.filter(
            ([message]) => message === 'check already in flight, reusing the pending promise',
          ),
        ).toHaveLength(reuseLogsBeforeClick);
        rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS);
        fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
        expect(showCheckNowResult).not.toHaveBeenCalled();
        expect(manualCheckPhases(rig)).toEqual(['started', 'started']);
        rig.now = new Date(rig.now.getTime() + MANUAL_CHECK_WATCHDOG_MS - UPDATE_CHECK_DEADLINE_MS);
        fireTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS);
        expect(rig.dispatches).toContain('check-now-watchdog-fired');
        expect(manualCheckPhases(rig)).toEqual(['started', 'started', 'settled']);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(showCheckNowResult).toHaveBeenCalledTimes(1);
      expect(showCheckNowResult).toHaveBeenCalledWith(
        outcome === 'reject'
          ? { kind: 'error', message: retryError.message }
          : outcome === 'deadline'
            ? { kind: 'error', message: MANUAL_CHECK_TIMED_OUT_MESSAGE }
            : { kind: 'not-available', currentVersion: '0.4.0' },
      );
      expect(manualCheckPhases(rig)).toEqual(
        outcome === 'deadline' ? ['started', 'started', 'settled'] : ['started', 'settled'],
      );
      if (outcome !== 'deadline')
        expect(rig.clock.clearTimeout).toHaveBeenCalledWith(deadlineHandle);
      if (outcome === 'resolve') {
        expect(rig.logger.info).toHaveBeenCalledWith('post-fallback checkForUpdates resolved', {
          menuCheckPending: true,
        });
      }
      if (outcome === 'reject') {
        expect(rig.logger.warn).toHaveBeenCalledWith('post-fallback checkForUpdates rejected', {
          code: retryError.code,
          err: retryError,
          menuCheckPending: true,
        });
      }
      if (outcome === 'deadline') {
        expect(rig.logger.warn).toHaveBeenCalledWith('update check exceeded its deadline', {
          ms: UPDATE_CHECK_DEADLINE_MS,
          ageMs: UPDATE_CHECK_DEADLINE_MS,
          menuCheckPending: true,
          fallbackRetryPending: true,
          usingProxyFeed: false,
          proxyFallbackTried: true,
        });
        expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
        expect(rig.logger.warn).not.toHaveBeenCalledWith(
          'post-fallback checkForUpdates rejected',
          expect.anything(),
        );
        expect(rig.logger.debug).not.toHaveBeenCalledWith(
          'post-fallback checkForUpdates rejected',
          expect.anything(),
        );
        expect(rig.clock.clearTimeout).not.toHaveBeenCalledWith(deadlineHandle);
        const feedCalls = rig.updater.setFeedURL.mock.calls.length;
        rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
        expect(manualCheckPhases(rig)).toEqual([
          'started',
          'started',
          'settled',
          'started',
          'settled',
        ]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
        expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(feedCalls);
        expect(showCheckNowResult).toHaveBeenCalledTimes(2);
        expect(showCheckNowResult).toHaveBeenLastCalledWith({
          kind: 'error',
          message: UPDATE_CHECK_WEDGED_MESSAGE,
        });
        expect(manualCheckPhases(rig)).toEqual([
          'started',
          'started',
          'settled',
          'started',
          'settled',
        ]);
        expect(rig.logger.warn).toHaveBeenCalledWith(
          'check already in flight, reusing the pending promise',
          {
            ageMs: MANUAL_CHECK_WATCHDOG_MS,
            timedOut: true,
            menuCheckPending: true,
            fallbackRetryPending: true,
            usingProxyFeed: false,
            proxyFallbackTried: true,
          },
        );
        expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
        expect(rig.updater.setFeedURL).toHaveBeenCalledTimes(feedCalls);
        retry.resolve(undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(showCheckNowResult).toHaveBeenCalledTimes(2);
        expect(rig.clock.clearTimeout).toHaveBeenCalledWith(deadlineHandle);
        rig.updater.checkForUpdates.mockResolvedValue(undefined);
        fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
        expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(3);
        expect(rig.updater.setFeedURL).toHaveBeenLastCalledWith({
          provider: 'generic',
          url: `${PROXY_BASE}/stable`,
          useMultipleRangeRequest: false,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(showCheckNowResult).toHaveBeenCalledTimes(2);
      }
    },
  );

  test.each(['available', 'not-available', 'error'] as const)(
    'a stable proxy channel-file failure lets the GitHub retry report %s exactly once',
    async (outcome) => {
      const showCheckNowResult = vi.fn(() => {});
      const { rig } = makeRig({
        appVersion: '0.4.0',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        showCheckNowResult,
      });
      await Promise.resolve();
      const finishRetry = Promise.withResolvers<undefined>();
      const proxyError = Object.assign(new Error('proxy channel missing'), {
        code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
      });
      const retryError = Object.assign(new Error('GitHub unavailable'), { code: 'HTTP_ERROR_503' });
      rig.updater.checkForUpdates.mockImplementation(async () => {
        const feed = rig.updater.setFeedURL.mock.calls.at(-1)?.[0];
        if (typeof feed === 'object' && feed.provider === 'generic') {
          return rejectAfterErrorEvent(rig.updater, proxyError);
        }
        if (typeof feed === 'object' && feed.provider === 'github') {
          await finishRetry.promise;
          if (outcome === 'error') {
            return rejectAfterErrorEvent(rig.updater, retryError);
          }
          rig.updater.emit(`update-${outcome}`, {
            version: outcome === 'available' ? '0.4.1' : '0.4.0',
          });
          return undefined;
        }
        throw new Error('unexpected updater feed');
      });

      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(showCheckNowResult).not.toHaveBeenCalled();
      finishRetry.resolve(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(showCheckNowResult).toHaveBeenCalledTimes(1);
      if (outcome === 'available') {
        expect(showCheckNowResult).toHaveBeenCalledWith({
          kind: 'available',
          currentVersion: '0.4.0',
          latestVersion: '0.4.1',
          download: 'background',
        });
        expect(showCheckNowResult).not.toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'not-available' }),
        );
      } else if (outcome === 'not-available') {
        expect(showCheckNowResult).toHaveBeenCalledWith({
          kind: 'not-available',
          currentVersion: '0.4.0',
        });
      } else {
        expect(showCheckNowResult).toHaveBeenCalledWith({
          kind: 'error',
          message: retryError.message,
        });
      }
      expect(
        rig.updater.setFeedURL.mock.calls.filter(
          ([feed]) => typeof feed === 'object' && feed.provider === 'github',
        ),
      ).toHaveLength(1);
      expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(3);
    },
  );

  test('a synchronous GitHub feed switch failure reports the manual check error exactly once', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
    });
    await Promise.resolve();
    const proxyError = Object.assign(new Error('proxy unavailable'), { code: 'HTTP_ERROR_503' });
    rig.updater.setFeedURL.mockImplementation((feed) => {
      if (typeof feed === 'object' && feed.provider === 'github') {
        throw new Error('GitHub feed switch failed');
      }
    });
    rig.updater.checkForUpdates.mockImplementation(() =>
      rejectAfterErrorEvent(rig.updater, proxyError),
    );

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({ kind: 'error', message: proxyError.message });
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(
      rig.updater.setFeedURL.mock.calls.filter(
        ([feed]) => typeof feed === 'object' && feed.provider === 'github',
      ),
    ).toHaveLength(1);
  });

  test.each(['update-available', 'update-not-available', 'error', 'resolve', 'reject'] as const)(
    '%s clears the manual watchdog and prevents a later timeout dialog',
    async (outcome) => {
      const showCheckNowResult = vi.fn(() => {});
      const { rig } = makeRig({ showCheckNowResult, isPackaged: false });
      rig.updater.checkForUpdates = vi.fn(() =>
        outcome === 'reject'
          ? Promise.reject(new Error('network unavailable'))
          : Promise.resolve(null),
      );
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      const [watchdogHandle, watchdog] = liveTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS);
      expect(watchdog.state).toBe('live');

      if (outcome === 'error') rig.updater.emit('error', new Error('network unavailable'));
      else if (outcome !== 'resolve' && outcome !== 'reject') {
        rig.updater.emit(outcome, { version: '0.3.2' });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rig.clock.clearTimeout).toHaveBeenCalledWith(watchdogHandle);
      expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
      expect(showCheckNowResult).toHaveBeenCalledTimes(1);
      if (outcome === 'resolve') {
        expect(showCheckNowResult).toHaveBeenCalledWith({ kind: 'updater-inactive' });
      }
      showCheckNowResult.mockClear();
      watchdog.cb();
      expect(showCheckNowResult).not.toHaveBeenCalled();
      expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    },
  );

  test('destroy clears a pending manual watchdog without showing a dialog', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig, handle } = makeRig({ showCheckNowResult, isPackaged: false });
    rig.updater.checkForUpdates = vi.fn(() => new Promise(() => {}));
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    const [watchdogHandle, watchdog] = liveTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS);
    handle.destroy();
    expect(rig.clock.clearTimeout).toHaveBeenCalledWith(watchdogHandle);
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    watchdog.cb();
    expect(showCheckNowResult).not.toHaveBeenCalled();
  });

  test('a throwing result dialog does not escape the verdict event or prevent settlement', () => {
    const dialogError = new Error('native dialog unavailable');
    const { rig } = makeRig({
      isPackaged: false,
      showCheckNowResult: () => {
        throw dialogError;
      },
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    const [watchdogHandle] = liveTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS);

    expect(() => rig.updater.emit('update-not-available', { version: '0.3.1' })).not.toThrow();
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    expect(rig.clock.clearTimeout).toHaveBeenCalledWith(watchdogHandle);
    expect(rig.logger.error).toHaveBeenCalledWith(
      'showCheckNowResult threw, check-now result dialog not shown',
      { err: dialogError, result: { kind: 'not-available', currentVersion: '0.3.1' } },
    );
  });

  test('an inactive updater shows the updater-inactive result and allows another manual check', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ showCheckNowResult });
    await Promise.resolve();
    let phasesAtDialog: Array<'started' | 'settled'> = [];
    showCheckNowResult.mockImplementation(() => {
      phasesAtDialog = manualCheckPhases(rig);
    });
    rig.updater.checkForUpdates = vi.fn(() => Promise.resolve(null));

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    const [watchdogHandle, watchdog] = liveTimerFor(rig.clock, MANUAL_CHECK_WATCHDOG_MS);
    expect(manualCheckPhases(rig)).toEqual(['started']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(phasesAtDialog).toEqual(['started', 'settled']);
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({ kind: 'updater-inactive' });
    expect(rig.clock.clearTimeout).toHaveBeenCalledWith(watchdogHandle);
    watchdog.cb();
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled', 'started']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled', 'started', 'settled']);
    expect(showCheckNowResult).toHaveBeenCalledTimes(2);
    expect(showCheckNowResult).toHaveBeenLastCalledWith({ kind: 'updater-inactive' });
  });

  test('a verdict-less check settles silently and allows another manual check', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ showCheckNowResult });
    await Promise.resolve();
    rig.updater.checkForUpdates = vi.fn(() => Promise.resolve(undefined));

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(manualCheckPhases(rig)).toEqual(['started']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    expect(showCheckNowResult).not.toHaveBeenCalled();

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled', 'started']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled', 'started', 'settled']);
    expect(showCheckNowResult).not.toHaveBeenCalled();
    expect(rig.logger.info).toHaveBeenCalledWith('check-now resolved without a verdict');
  });

  test('update-not-available after menu-check fires not-available result', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ appVersion: '0.4.0-beta.13', showCheckNowResult });
    let phasesAtDialog: Array<'started' | 'settled'> = [];
    showCheckNowResult.mockImplementation(() => {
      phasesAtDialog = manualCheckPhases(rig);
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(manualCheckPhases(rig)).toEqual(['started']);
    rig.updater.emit('update-not-available', { version: '0.4.0-beta.13' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(phasesAtDialog).toEqual(['started', 'settled']);
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'not-available',
      currentVersion: '0.4.0-beta.13',
    });
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
  });

  test('update-available after menu-check fires available result with versions', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.4.0-beta.13',
      showCheckNowResult,
    });
    let phasesAtDialog: Array<'started' | 'settled'> = [];
    showCheckNowResult.mockImplementation(() => {
      phasesAtDialog = manualCheckPhases(rig);
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(manualCheckPhases(rig)).toEqual(['started']);
    rig.updater.emit('update-available', { version: '0.4.0-beta.14' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(phasesAtDialog).toEqual(['started', 'settled']);
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'available',
      currentVersion: '0.4.0-beta.13',
      latestVersion: '0.4.0-beta.14',
      download: 'background',
    });
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
  });

  test('error after menu-check fires error result with the message', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ showCheckNowResult });
    let phasesAtDialog: Array<'started' | 'settled'> = [];
    showCheckNowResult.mockImplementation(() => {
      phasesAtDialog = manualCheckPhases(rig);
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(manualCheckPhases(rig)).toEqual(['started']);
    rig.updater.emit('error', new Error('network timeout'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(phasesAtDialog).toEqual(['started', 'settled']);
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'error',
      message: 'network timeout',
    });
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
  });

  test('ERR_UPDATER_CHANNEL_FILE_NOT_FOUND routes to not-available', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ appVersion: '0.5.0-beta.21', showCheckNowResult });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    const err = Object.assign(
      new Error(
        'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/inkeep/openknowledge/releases/download/v0.5.0-beta.22/latest-mac.yml): HttpError: 404',
      ),
      { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' },
    );
    rig.updater.emit('error', err);
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'not-available',
      currentVersion: '0.5.0-beta.21',
    });
  });

  test('other classified updater errors still surface kind=error (channel-file-not-found and no-published-versions are the only narrow cases)', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ showCheckNowResult });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    const err = Object.assign(new Error('zip missing'), {
      code: 'ERR_UPDATER_ZIP_FILE_NOT_FOUND',
    });
    rig.updater.emit('error', err);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'error',
      message: 'zip missing',
    });
  });

  test('periodic check (NO menu-check) does NOT fire showCheckNowResult', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ showCheckNowResult });
    rig.updater.emit('update-not-available', { version: '0.4.0-beta.13' });
    expect(showCheckNowResult).not.toHaveBeenCalled();
    expect(manualCheckPhases(rig)).toEqual([]);
  });

  test('subsequent events after dispatch do NOT re-fire (single-shot per check-now)', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ showCheckNowResult });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-not-available', { version: '0.4.0-beta.13' });
    rig.updater.emit('update-not-available', { version: '0.4.0-beta.13' });
    rig.updater.emit('error', new Error('next-cycle network error'));
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
  });

  test('checkForUpdates synchronous reject fires error result', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ showCheckNowResult });
    await Promise.resolve();
    rig.updater.checkForUpdates = vi.fn(() => Promise.reject(new Error('feed not reachable')));
    let phasesAtDialog: Array<'started' | 'settled'> = [];
    showCheckNowResult.mockImplementation(() => {
      phasesAtDialog = manualCheckPhases(rig);
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(manualCheckPhases(rig)).toEqual(['started']);
    await new Promise((r) => setTimeout(r, 0));
    expect(phasesAtDialog).toEqual(['started', 'settled']);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'error',
      message: 'feed not reachable',
    });
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
  });

  test('checkForUpdates synchronous reject with ERR_UPDATER_CHANNEL_FILE_NOT_FOUND routes to not-available', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({ appVersion: '0.5.0-beta.21', showCheckNowResult });
    await Promise.resolve();
    const err = Object.assign(new Error('Cannot find latest-mac.yml ...: HttpError: 404'), {
      code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
    });
    rig.updater.checkForUpdates = vi.fn(() => Promise.reject(err));
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    await new Promise((r) => setTimeout(r, 0));
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'not-available',
      currentVersion: '0.5.0-beta.21',
    });
  });
});

describe('a download that fails after the menu check said "available"', () => {
  const offered = {
    kind: 'available',
    currentVersion: '0.4.0',
    latestVersion: '0.5.0',
    download: 'background',
  } as const;
  const downloadFailed = {
    kind: 'download-failed',
    latestVersion: '0.5.0',
    message: UPDATE_DOWNLOAD_FAILED_MESSAGE,
  } as const;

  function assetMissing(): Error {
    return Object.assign(new Error('Cannot find OpenKnowledge-amd64.deb in the latest release'), {
      code: 'ERR_UPDATER_ASSET_NOT_FOUND',
    });
  }

  test.each(['error-then-reject', 'reject-only'] as const)(
    'shows a download-failed dialog after the available dialog (%s)',
    async (failure) => {
      const showCheckNowResult = vi.fn(() => {});
      const { rig } = makeRig({
        appVersion: '0.4.0',
        platform: 'linux',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        showCheckNowResult,
      });
      await Promise.resolve();
      rig.updater.downloadUpdate.mockImplementation(() =>
        failure === 'error-then-reject'
          ? rejectAfterErrorEvent(rig.updater, assetMissing())
          : Promise.reject(assetMissing()),
      );
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      rig.updater.emit('update-available', { version: '0.5.0' });
      expect(showCheckNowResult).toHaveBeenCalledExactlyOnceWith(offered);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(showCheckNowResult.mock.calls).toEqual([[offered], [downloadFailed]]);
      expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
      expect(rig.dispatches).toContain('check-now-download-failed-shown');
    },
  );

  test('a synchronous asset-not-found throw from downloadUpdate reports only the download failure', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.4.0',
      platform: 'linux',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
    });
    await Promise.resolve();
    rig.updater.downloadUpdate.mockImplementation(() => {
      throw assetMissing();
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(() => rig.updater.emit('update-available', { version: '0.5.0' })).not.toThrow();
    expect(showCheckNowResult).toHaveBeenCalledExactlyOnceWith(downloadFailed);
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(showCheckNowResult.mock.calls).toEqual([[downloadFailed]]);
    expect(rig.dispatches.filter((kind) => kind === 'check-now-download-failed-shown')).toEqual([
      'check-now-download-failed-shown',
    ]);
  });

  test('two menu checks sharing one in-flight download report its failure once', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const download = Promise.withResolvers<never>();
    const { rig } = makeRig({
      appVersion: '0.4.0',
      platform: 'linux',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
      updaterSetup: (updater) => {
        updater.downloadUpdate = vi.fn(() => download.promise);
      },
    });
    await Promise.resolve();
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.5.0' });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.5.0' });
    download.reject(assetMissing());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(showCheckNowResult.mock.calls).toEqual([[offered], [offered], [downloadFailed]]);
  });

  test('a menu check that joins a background download in flight reports its failure once', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const download = Promise.withResolvers<never>();
    const { rig } = makeRig({
      appVersion: '0.4.0',
      platform: 'linux',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
      updaterSetup: (updater) => {
        updater.downloadUpdate = vi.fn(() => download.promise);
      },
    });
    await Promise.resolve();
    rig.updater.emit('update-available', { version: '0.5.0' });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.5.0' });
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(2);
    download.reject(assetMissing());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(showCheckNowResult.mock.calls).toEqual([[offered], [downloadFailed]]);
  });

  test('a launch or periodic download failure stays log-only', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
    });
    await Promise.resolve();
    rig.updater.downloadUpdate.mockImplementation(() =>
      rejectAfterErrorEvent(rig.updater, assetMissing()),
    );
    rig.updater.emit('update-available', { version: '0.5.0' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).not.toHaveBeenCalled();
    expect(rig.dispatches).not.toContain('check-now-download-failed-shown');
  });

  test('a failed download never arms the ready card or a pending install', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.4.0',
      platform: 'linux',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
    });
    await Promise.resolve();
    rig.updater.downloadUpdate.mockImplementation(() =>
      rejectAfterErrorEvent(rig.updater, assetMissing()),
    );
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.5.0' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.5.0' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rig.captured.filter((entry) => entry.channel === 'ok:update:downloaded')).toEqual([]);
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.attemptedInstall).toBeNull();
    expect(showCheckNowResult.mock.calls).toEqual([
      [offered],
      [downloadFailed],
      [offered],
      [downloadFailed],
    ]);
  });

  test.each([
    { retry: 'downloads', dialogs: [[offered]] },
    { retry: 'not-available', dialogs: [[offered], [downloadFailed]] },
    { retry: 'download-fails', dialogs: [[offered], [downloadFailed]] },
    { retry: 'check-fails', dialogs: [[offered], [downloadFailed]] },
  ] as const)(
    'a proxy download failure waits for the GitHub retry before reporting (retry $retry)',
    async ({ retry, dialogs }) => {
      const showCheckNowResult = vi.fn(() => {});
      const { rig } = makeRig({
        appVersion: '0.4.0',
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        showCheckNowResult,
      });
      await Promise.resolve();
      const proxyDownloadError = Object.assign(new Error('proxy unavailable'), {
        code: 'HTTP_ERROR_503',
      });
      rig.updater.checkForUpdates.mockImplementation(() => {
        const feed = rig.updater.setFeedURL.mock.calls.at(-1)?.[0];
        if (typeof feed !== 'object' || feed.provider !== 'github') {
          return Promise.resolve(undefined);
        }
        if (retry === 'check-fails') {
          return rejectAfterErrorEvent(
            rig.updater,
            Object.assign(new Error('GitHub unavailable'), { code: 'HTTP_ERROR_503' }),
          );
        }
        return new Promise<undefined>((resolve) => setTimeout(resolve, 0)).then(() => {
          rig.updater.emit(
            retry === 'not-available' ? 'update-not-available' : 'update-available',
            { version: '0.5.0' },
          );
          return undefined;
        });
      });
      rig.updater.downloadUpdate.mockImplementation(() => {
        if (rig.updater.downloadUpdate.mock.calls.length === 1) {
          return rejectAfterErrorEvent(rig.updater, proxyDownloadError);
        }
        if (retry === 'download-fails') {
          return rejectAfterErrorEvent(rig.updater, assetMissing());
        }
        rig.updater.emit('update-downloaded', { version: '0.5.0' });
        return Promise.resolve([]);
      });
      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      rig.updater.emit('update-available', { version: '0.5.0' });
      for (let tick = 0; tick < 4; tick++) await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rig.updater.setFeedURL).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'github' }),
      );
      expect(showCheckNowResult.mock.calls).toEqual(dialogs);
      expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    },
  );

  test('destroy before the download fails shows no dialog', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const download = Promise.withResolvers<never>();
    const { rig, handle } = makeRig({
      appVersion: '0.4.0',
      proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
      showCheckNowResult,
      updaterSetup: (updater) => {
        updater.downloadUpdate = vi.fn(() => download.promise);
      },
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.5.0' });
    handle.destroy();
    download.reject(assetMissing());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(showCheckNowResult.mock.calls).toEqual([[offered]]);
  });
});

describe('buildCheckNowResultFromError', () => {
  test('ERR_UPDATER_CHANNEL_FILE_NOT_FOUND maps to not-available with currentVersion', () => {
    const err = Object.assign(new Error('Cannot find …'), {
      code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
    });
    const result = buildCheckNowResultFromError(err, '0.5.0-beta.21');
    expect(result).toEqual({ kind: 'not-available', currentVersion: '0.5.0-beta.21' });
  });

  test('other classified codes map to error with the error.message', () => {
    const err = Object.assign(new Error('zip missing'), {
      code: 'ERR_UPDATER_ZIP_FILE_NOT_FOUND',
    });
    const result = buildCheckNowResultFromError(err, '0.5.0-beta.21');
    expect(result).toEqual({ kind: 'error', message: 'zip missing' });
  });

  test('non-classified errors map to error with the error.message', () => {
    const result = buildCheckNowResultFromError(new Error('network timeout'), '0.5.0-beta.21');
    expect(result).toEqual({ kind: 'error', message: 'network timeout' });
  });

  test('empty error.message falls back to the generic failure message', () => {
    const result = buildCheckNowResultFromError(new Error(''), '0.5.0-beta.21');
    expect(result).toEqual({ kind: 'error', message: UPDATE_CHECK_FAILED_MESSAGE });
  });

  test('non-Error rejection (string) maps to error with the string', () => {
    const result = buildCheckNowResultFromError('something blew up', '0.5.0-beta.21');
    expect(result).toEqual({ kind: 'error', message: 'something blew up' });
  });

  test('non-Error rejection (empty string) falls back to the generic failure message', () => {
    const result = buildCheckNowResultFromError('', '0.5.0-beta.21');
    expect(result).toEqual({ kind: 'error', message: UPDATE_CHECK_FAILED_MESSAGE });
  });

  test('non-Error rejection (other) falls back to the generic message', () => {
    const result = buildCheckNowResultFromError({ weird: true }, '0.5.0-beta.21');
    expect(result).toEqual({ kind: 'error', message: UPDATE_CHECK_FAILED_MESSAGE });
  });
});

describe('handle.checkForUpdatesNow() routes the menu through runMenuDrivenCheck', () => {
  test('a menu click arms menuCheckPending so the result reaches showCheckNowResult', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig, handle } = makeRig({ appVersion: '0.4.0-beta.27', showCheckNowResult });
    void handle.checkForUpdatesNow();
    rig.updater.emit('update-not-available', { version: '0.4.0-beta.27' });
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'not-available',
      currentVersion: '0.4.0-beta.27',
    });
  });
});

describe('dev-mode guard (isPackaged=false)', () => {
  test('a hung manual check in an unpackaged build does not start periodic checks at its deadline', () => {
    const { rig } = makeRig({
      isPackaged: false,
      updaterSetup: (updater) => {
        updater.checkForUpdates = vi.fn(() => new Promise(() => {}));
      },
    });
    expect(rig.updater.checkForUpdates).not.toHaveBeenCalled();
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    rig.now = new Date(rig.now.getTime() + UPDATE_CHECK_DEADLINE_MS);
    fireTimerFor(rig.clock, UPDATE_CHECK_DEADLINE_MS);
    expect(
      rig.clock.setTimeout.mock.calls.filter(([, ms]) => ms === UPDATE_CHECK_INTERVAL_MS),
    ).toHaveLength(0);
    expect(() => fireTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toThrow();
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test('skips first-launch checkForUpdates when isPackaged=false and forceDevBypass=false', async () => {
    const { rig } = makeRig({ isPackaged: false });
    await Promise.resolve();
    expect(rig.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('skipped-dev-mode' as DispatchKind);
  });

  test('forceDevBypass=true allows the check to run even when isPackaged=false', async () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    let state: AppState = emptyState();
    const primaryWindow = makeFakeWindow(captured);
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: false,
      forceDevBypass: true,
      clock,
      now: () => new Date(),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    await Promise.resolve();
    expect(updater.checkForUpdates).toHaveBeenCalled();
  });

  test('event handlers stay wired in dev-mode so unit tests can drive them', () => {
    const { rig } = makeRig({ isPackaged: false });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    const toastA = rig.captured.filter((c) => c.channel === 'ok:update:downloaded');
    expect(toastA).toHaveLength(1);
  });

  test('boot-time failed-install notice suppressed when isPackaged=false', () => {
    const { rig } = makeRig({
      isPackaged: false,
      attemptedInstall: '0.5.0',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.4.0',
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.dispatches).not.toContain('install-failed-on-boot' as DispatchKind);
  });

  test('boot-time whats-new toast suppressed when isPackaged=false (lastSeenVersion still advances)', () => {
    const { rig } = makeRig({
      isPackaged: false,
      lastSeenVersion: '0.3.0',
      appVersion: '0.3.1',
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:whats-new')).toHaveLength(0);
    expect(rig.dispatches).not.toContain('whats-new-toast-b' as DispatchKind);
    expect(rig.state.lastSeenVersion).toBe('0.3.1');
  });

  test('forceDevBypass=true re-enables the boot-time failed-install notice', () => {
    const { rig } = makeRig({
      isPackaged: false,
      forceDevBypass: true,
      attemptedInstall: '0.5.0',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      appVersion: '0.4.0',
    });
    const failed = rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed');
    expect(failed).toHaveLength(1);
    expect(rig.dispatches).toContain('install-failed-on-boot' as DispatchKind);
  });

  test('forceDevBypass=true re-enables the boot-time whats-new toast', () => {
    const { rig } = makeRig({
      isPackaged: false,
      forceDevBypass: true,
      lastSeenVersion: '0.3.0',
      appVersion: '0.3.1',
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:whats-new')).toHaveLength(1);
    expect(rig.dispatches).toContain('whats-new-toast-b' as DispatchKind);
  });
});

describe('download-progress', () => {
  test('with no download in flight, only logs: no IPC dispatch or state write', () => {
    const { rig } = makeRig();
    const prevState = { ...rig.state };
    rig.updater.emit('download-progress', { percent: 50, bytesPerSecond: 1_000_000 });
    expect(rig.captured).toHaveLength(0);
    expect(rig.state).toEqual(prevState);
    expect(rig.logger.debug).toHaveBeenCalled();
  });

  test('while a download is in flight, sends whole percents to every window, skipping repeats, at most every 200ms, and always the finish', () => {
    const { rig } = makeRig({ extraWindowCount: 1 });
    rig.updater.emit('update-available', { version: '0.5.0' });
    const sentTo = (win: CapturedSend[]) =>
      win.filter((c) => c.channel === 'ok:update:download-progress').map((c) => c.payload);
    const at = (ms: number) => {
      rig.now = new Date(Date.parse('2026-04-21T12:00:00.000Z') + ms);
    };

    at(0);
    rig.updater.emit('download-progress', { percent: 3.7 });
    at(50);
    rig.updater.emit('download-progress', { percent: 9.2 });
    at(260);
    rig.updater.emit('download-progress', { percent: 41.9 });
    at(520);
    rig.updater.emit('download-progress', { percent: 41.95 });
    at(560);
    rig.updater.emit('download-progress', { percent: 100 });

    expect(rig.windows).toHaveLength(2);
    for (const win of rig.windows) {
      expect(sentTo(win)).toEqual([
        { version: '0.5.0', percent: 3 },
        { version: '0.5.0', percent: 41 },
        { version: '0.5.0', percent: 100 },
      ]);
    }
  });

  test('a download that starts over reports from its new percent, not the old high mark', () => {
    const { rig } = makeRig();
    const sent = () =>
      rig.captured.filter((c) => c.channel === 'ok:update:download-progress').map((c) => c.payload);
    const at = (ms: number) => {
      rig.now = new Date(Date.parse('2026-04-21T12:00:00.000Z') + ms);
    };

    rig.updater.emit('update-available', { version: '0.5.0' });
    at(0);
    rig.updater.emit('download-progress', { percent: 60 });
    at(1_000);
    rig.updater.emit('download-progress', { percent: 100 });
    at(2_000);
    rig.updater.emit('download-progress', { percent: 5 });
    at(3_000);
    rig.updater.emit('download-progress', { percent: 30 });

    expect(sent()).toEqual([
      { version: '0.5.0', percent: 60 },
      { version: '0.5.0', percent: 100 },
      { version: '0.5.0', percent: 5 },
      { version: '0.5.0', percent: 30 },
    ]);
  });
});

describe('destroy() teardown', () => {
  test('a manual check after destroy resolves without a new phase, timer, request, or dialog', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig, handle } = makeRig({
      isPackaged: false,
      showCheckNowResult,
      updaterSetup: (updater) => {
        updater.checkForUpdates = vi.fn(() => new Promise(() => {}));
      },
    });
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    handle.destroy();
    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    const timerCount = rig.clock.setTimeout.mock.calls.length;

    await expect(handle.checkForUpdatesNow()).resolves.toBeUndefined();

    expect(manualCheckPhases(rig)).toEqual(['started', 'settled']);
    expect(rig.clock.setTimeout).toHaveBeenCalledTimes(timerCount);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).not.toHaveBeenCalled();
  });

  test('detaches all 6 event listeners', () => {
    const { rig, handle } = makeRig();
    handle.destroy();
    expect(rig.updater.listenerCount('checking-for-update')).toBe(0);
    expect(rig.updater.listenerCount('update-available')).toBe(0);
    expect(rig.updater.listenerCount('update-not-available')).toBe(0);
    expect(rig.updater.listenerCount('download-progress')).toBe(0);
    expect(rig.updater.listenerCount('update-downloaded')).toBe(0);
    expect(rig.updater.listenerCount('error')).toBe(0);
  });

  test('after destroy(), emitting an event does NOT fire handler side-effects', () => {
    const { rig, handle } = makeRig();
    handle.destroy();
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    const toastA = rig.captured.filter((c) => c.channel === 'ok:update:downloaded');
    expect(toastA).toHaveLength(0);
  });
});

describe('single-window dispatch (Finding #1 guard)', () => {
  test('update-downloaded sends to exactly one target even when primary changes between dispatches', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const capturedA: CapturedSend[] = [];
    const capturedB: CapturedSend[] = [];
    const windowA = makeFakeWindow(capturedA);
    const windowB = makeFakeWindow(capturedB);
    let primary: SendTarget = windowA;
    let state: AppState = emptyState();
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => primary,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
    });

    updater.emit('update-downloaded', { version: '0.3.3' });
    expect(capturedA.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
    expect(capturedB.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(0);

    primary = windowB;
    updater.emit('update-downloaded', { version: '0.3.4' });
    expect(capturedA.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
    expect(capturedB.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
  });

  test('getPrimaryWindow returning null → broadcast no-ops (no crash)', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    let state: AppState = emptyState();
    expect(() => {
      startAutoUpdater({
        updater,
        personalSettings: startCloudUpdateSettings().settings,
        ipcMain: ipc,
        readState: () => state,
        writeState: (next) => {
          state = next;
        },
        getPrimaryWindow: () => null,
        getAppVersion: () => '0.3.1',
        isPackaged: true,
        clock,
        now: () => new Date(),
      });
      updater.emit('update-downloaded', { version: '0.3.3' });
    }).not.toThrow();
    expect(state.versionPendingInstall).toBe('0.3.3');
  });
});

describe('markCheckSucceeded routes through persistSafely (Critical #1)', () => {
  test('update-available: writeState throws → caught, no rethrow', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    const state: AppState = emptyState();
    const logger = {
      info: vi.fn(() => {}),
      warn: vi.fn(() => {}),
      error: vi.fn(() => {}),
      debug: vi.fn(() => {}),
    };
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      logger,
    });
    expect(() => updater.emit('update-available', { version: '0.3.2' })).not.toThrow();
    expect(logger.error).toHaveBeenCalled();
    expect(state.lastSuccessfulCheckAt).toBeNull();
  });

  test('update-not-available: writeState throws → caught, no rethrow', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    const state: AppState = emptyState();
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: () => {
        throw new Error('disk full');
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    expect(() => updater.emit('update-not-available', { version: '0.3.1' })).not.toThrow();
    expect(state.lastSuccessfulCheckAt).toBeNull();
  });
});

describe('Toast B persist-before-emit + whenRendererReady (Major #1)', () => {
  test('persist failure on lastSeenVersion advance → no Toast B broadcast', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    const state: AppState = { ...emptyState(), lastSeenVersion: '0.3.0' };
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    const whatsNew = captured.filter((c) => c.channel === 'ok:update:whats-new');
    expect(whatsNew).toHaveLength(0);
    expect(state.lastSeenVersion).toBe('0.3.0');
  });

  test('whenRendererReady defers Toast B until scheduler fires', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    let state: AppState = { ...emptyState(), lastSeenVersion: '0.3.0' };
    let deferredFn: (() => void) | null = null;
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      whenRendererReady: (fn) => {
        deferredFn = fn;
      },
      clock,
      now: () => new Date(),
    });
    expect(state.lastSeenVersion).toBe('0.3.1');
    const beforeFire = captured.filter((c) => c.channel === 'ok:update:whats-new');
    expect(beforeFire).toHaveLength(0);
    expect(deferredFn).not.toBeNull();
    deferredFn?.();
    const afterFire = captured.filter((c) => c.channel === 'ok:update:whats-new');
    expect(afterFire).toHaveLength(1);
  });

  test('no whenRendererReady → immediate fire (pre-fix behavior for tests)', () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    let state: AppState = { ...emptyState(), lastSeenVersion: '0.3.0' };
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
    });
    const whatsNew = captured.filter((c) => c.channel === 'ok:update:whats-new');
    expect(whatsNew).toHaveLength(1);
  });
});

describe('relaunch-now idempotency (Major #2)', () => {
  test('second invocation sees the committed install → no second quitAndInstall', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    const first = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    const second = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    const [, duplicate] = await Promise.all([first, second]);
    expect(duplicate).toEqual({
      kind: 'relaunch-now',
      ok: false,
      reason: 'already-installing',
    });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.dispatches).toContain('relaunch-double-invoke-blocked' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBeNull();
  });

  test('persistSafely failure → no quitAndInstall call (better to retry)', async () => {
    const updater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    const state: AppState = { ...emptyState(), versionPendingInstall: '0.3.2' };
    startAutoUpdater({
      updater,
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: () => {
        throw new Error('EACCES');
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
      logger: {
        info: vi.fn(() => {}),
        warn: vi.fn(() => {}),
        error: vi.fn(() => {}),
        debug: vi.fn(() => {}),
      },
    });
    updater.emit('update-downloaded', { version: '0.3.2' });
    await expect(
      Promise.resolve(ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(state.versionPendingInstall).toBe('0.3.2');
  });
});

describe('bootAutoUpdater catch-path (Major #5)', () => {
  test('dynamic-import failure → returns null + logs error, no throw', async () => {
    const logger = {
      info: vi.fn(() => {}),
      warn: vi.fn(() => {}),
      error: vi.fn(() => {}),
      debug: vi.fn(() => {}),
    };
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    const state: AppState = emptyState();
    const handle = await bootAutoUpdater(
      () => Promise.reject(new Error('Cannot find module electron-updater')),
      {
        personalSettings: startCloudUpdateSettings().settings,
        ipcMain: makeFakeIpc(),
        readState: () => state,
        writeState: () => {},
        getPrimaryWindow: () => primaryWindow,
        getAppVersion: () => '0.3.1',
        isPackaged: true,
        clock: makeFakeClock(),
        now: () => new Date(),
        logger,
      },
    );
    expect(handle).toBeNull();
    expect(logger.error).toHaveBeenCalled();
    const errorCall = logger.error.mock.calls[0];
    expect((errorCall?.[1] as { err?: Error })?.err?.message).toContain('Cannot find module');
  });

  test('successful import → returns a real handle with destroy', async () => {
    const fakeUpdater = new FakeUpdater();
    const ipc = makeFakeIpc();
    const clock = makeFakeClock();
    const captured: CapturedSend[] = [];
    const primaryWindow = makeFakeWindow(captured);
    let state: AppState = emptyState();
    const handle = await bootAutoUpdater(() => Promise.resolve({ autoUpdater: fakeUpdater }), {
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: ipc,
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => primaryWindow,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock,
      now: () => new Date(),
    });
    expect(handle).not.toBeNull();
    expect(typeof handle?.destroy).toBe('function');
    handle?.destroy();
    expect(clock.clearTimeout).toHaveBeenCalled();
  });

  test('startAutoUpdater synchronous throw during wire-up is caught', async () => {
    const logger = {
      info: vi.fn(() => {}),
      warn: vi.fn(() => {}),
      error: vi.fn(() => {}),
      debug: vi.fn(() => {}),
    };
    const hostileUpdater = {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      channel: null,
      allowPrerelease: false,
      allowDowngrade: false,
      on: () => {
        throw new Error('API drift — event contract changed');
      },
      off: () => hostileUpdater as unknown as UpdaterLike,
      checkForUpdates: () => Promise.resolve(undefined),
      quitAndInstall: () => {},
    } as unknown as UpdaterLike;
    const handle = await bootAutoUpdater(() => Promise.resolve({ autoUpdater: hostileUpdater }), {
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: makeFakeIpc(),
      readState: () => emptyState(),
      writeState: () => {},
      getPrimaryWindow: () => null,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock: makeFakeClock(),
      now: () => new Date(),
      logger,
    });
    expect(handle).toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });

  test('resolveAutoUpdater handles .default.autoUpdater shape (real CJS-from-ESM)', async () => {
    const fakeUpdater = new FakeUpdater();
    const handle = await bootAutoUpdater(
      () => Promise.resolve({ default: { autoUpdater: fakeUpdater } }),
      {
        personalSettings: startCloudUpdateSettings().settings,
        ipcMain: makeFakeIpc(),
        readState: () => emptyState(),
        writeState: () => {},
        getPrimaryWindow: () => null,
        getAppVersion: () => '0.3.1',
        isPackaged: true,
        platform: 'darwin',
        clock: makeFakeClock(),
        now: () => new Date(),
      },
    );
    expect(handle).not.toBeNull();
    expect(fakeUpdater.autoDownload).toBe(false);
    expect(fakeUpdater.autoInstallOnAppQuit).toBe(false);
    expect(fakeUpdater.channel).toBe('latest');
    handle?.destroy();
  });

  test('resolveAutoUpdater still accepts the flat { autoUpdater } shape (test-mock compat)', async () => {
    const fakeUpdater = new FakeUpdater();
    const handle = await bootAutoUpdater(() => Promise.resolve({ autoUpdater: fakeUpdater }), {
      personalSettings: startCloudUpdateSettings().settings,
      ipcMain: makeFakeIpc(),
      readState: () => emptyState(),
      writeState: () => {},
      getPrimaryWindow: () => null,
      getAppVersion: () => '0.3.1',
      isPackaged: true,
      clock: makeFakeClock(),
      now: () => new Date(),
    });
    expect(handle).not.toBeNull();
    expect(fakeUpdater.autoDownload).toBe(false);
    handle?.destroy();
  });

  test('module exposes neither top-level nor .default.autoUpdater → logs + returns null', async () => {
    const logger = {
      info: vi.fn(() => {}),
      warn: vi.fn(() => {}),
      error: vi.fn(() => {}),
      debug: vi.fn(() => {}),
    };
    const handle = await bootAutoUpdater(
      () => Promise.resolve({ default: {} }) as unknown as Promise<{ autoUpdater: UpdaterLike }>,
      {
        personalSettings: startCloudUpdateSettings().settings,
        ipcMain: makeFakeIpc(),
        readState: () => emptyState(),
        writeState: () => {},
        getPrimaryWindow: () => null,
        getAppVersion: () => '0.3.1',
        isPackaged: true,
        clock: makeFakeClock(),
        now: () => new Date(),
        logger,
      },
    );
    expect(handle).toBeNull();
    expect(logger.error).toHaveBeenCalled();
    const errorCall = logger.error.mock.calls[0];
    expect((errorCall?.[1] as { err?: Error })?.err?.message).toContain(
      'electron-updater did not expose',
    );
  });
});

describe('staged-cache reclaim — fires only once every install commitment is settled', () => {
  test('clean boot (nothing pending, nothing attempted) invokes the reclaim hook once', () => {
    const reclaim = vi.fn(() => Promise.resolve());
    const { rig } = makeRig({ reclaimStagedUpdateCache: reclaim });
    expect(reclaim).toHaveBeenCalledTimes(1);
    expect(rig.dispatches.filter((d) => d === 'staged-cache-reclaimed')).toHaveLength(1);
  });

  test('boot after a committed install reclaims once reconciliation clears both gates', () => {
    const reclaim = vi.fn(() => Promise.resolve());
    const { rig } = makeRig({
      appVersion: '0.3.2',
      versionPendingInstall: '0.3.2',
      attemptedInstall: '0.3.2',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      reclaimStagedUpdateCache: reclaim,
    });
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.attemptedInstall).toBeNull();
    expect(reclaim).toHaveBeenCalledTimes(1);
  });

  test('a still-staged update (versionPendingInstall armed) blocks the reclaim', () => {
    const reclaim = vi.fn(() => Promise.resolve());
    const { rig } = makeRig({
      versionPendingInstall: '0.9.9',
      reclaimStagedUpdateCache: reclaim,
    });
    expect(rig.state.versionPendingInstall).toBe('0.9.9');
    expect(reclaim).not.toHaveBeenCalled();
    expect(rig.dispatches).not.toContain('staged-cache-reclaimed' as DispatchKind);
  });

  test('a failed install being surfaced (attemptedInstall armed) blocks the reclaim', () => {
    const reclaim = vi.fn(() => Promise.resolve());
    const { rig } = makeRig({
      attemptedInstall: '0.9.9',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      reclaimStagedUpdateCache: reclaim,
    });
    expect(rig.dispatches).toContain('install-failed-on-boot' as DispatchKind);
    expect(reclaim).not.toHaveBeenCalled();
  });

  test('the giveup boot keeps the staged build and skips the reclaim', () => {
    const reclaim = vi.fn(() => Promise.resolve());
    const { rig } = makeRig({
      attemptedInstall: '0.9.9',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      attemptedInstallSurfacedCount: INSTALL_FAILURE_MAX_SURFACES,
      reclaimStagedUpdateCache: reclaim,
    });
    expect(rig.dispatches).toContain('install-failed-giveup' as DispatchKind);
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.versionPendingInstall).toBe('0.9.9');
    expect(reclaim).not.toHaveBeenCalled();
  });

  test('a rejecting reclaim hook is logged, never thrown', async () => {
    const reclaim = vi.fn(() => Promise.reject(new Error('EACCES')));
    const { rig } = makeRig({ reclaimStagedUpdateCache: reclaim });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      rig.logger.warn.mock.calls.some((c) => c[0] === 'staged-update cache reclaim failed'),
    ).toBe(true);
  });

  test('no hook wired (dev build) → no dispatch, no throw', () => {
    const { rig } = makeRig();
    expect(rig.dispatches).not.toContain('staged-cache-reclaimed' as DispatchKind);
  });

  test('the launch check waits for the reclaim to settle (no rm/download interleave)', async () => {
    let resolveReclaim: (() => void) | undefined;
    const reclaim = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      resolveReclaim = resolve;
      return promise;
    });
    const { rig } = makeRig({ reclaimStagedUpdateCache: reclaim });
    expect(reclaim).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.updater.checkForUpdates).not.toHaveBeenCalled();
    resolveReclaim?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });
});

describe('linux manual-install fallback', () => {
  const STAGED_DEB = '/home/u/.cache/ok-updater/pending/ok_0.3.2_arm64.deb';

  function makeLinuxRig(opts: {
    hasGraphicalAuth: boolean;
    downloadedFile?: string | undefined;
    extraWindowCount?: number;
    emitDownloadEvent?: boolean;
    stateStagedInstallerPath?: string;
    stagedInstallerExists?: (path: string) => boolean;
  }) {
    const fallback = vi.fn(() => Promise.resolve());
    const hasAuth = vi.fn(() => opts.hasGraphicalAuth);
    const made = makeRig({
      platform: 'linux',
      versionPendingInstall: '0.3.2',
      ...(opts.stateStagedInstallerPath !== undefined
        ? { stagedInstallerPath: opts.stateStagedInstallerPath }
        : {}),
      extraWindowCount: opts.extraWindowCount ?? 0,
      linuxInstallSupport: {
        hasGraphicalAuth: hasAuth,
        showManualInstallFallback: fallback,
        ...(opts.stagedInstallerExists
          ? { stagedInstallerExists: opts.stagedInstallerExists }
          : {}),
      },
    });
    if (opts.emitDownloadEvent !== false) {
      made.rig.updater.emit('update-downloaded', {
        version: '0.3.2',
        downloadedFile: opts.downloadedFile ?? STAGED_DEB,
      });
    }
    return { ...made, fallback, hasAuth };
  }

  test('no graphical auth → fallback dialog instead of quitAndInstall, staged state preserved', async () => {
    const { rig, fallback } = makeLinuxRig({ hasGraphicalAuth: false, extraWindowCount: 1 });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.state.attemptedInstall).toBeNull();
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith({
      version: '0.3.2',
      installerPath: STAGED_DEB,
      packageKind: 'deb',
      command: `sudo apt install -- '${STAGED_DEB}'`,
    });
    expect(rig.dispatches).toContain('linux-manual-fallback-no-auth' as DispatchKind);
    expect(rig.dispatches).not.toContain('relaunch-now' as DispatchKind);
    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:downloaded').length).toBeGreaterThan(0);
      expect(win.filter((c) => c.channel === 'ok:update:relaunching')).toHaveLength(0);
    }
  });

  test('graphical auth present → normal quitAndInstall path, no fallback', async () => {
    const { rig, fallback, hasAuth } = makeLinuxRig({ hasGraphicalAuth: true });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(hasAuth).toHaveBeenCalled();
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  test('unrecognized staged format (AppImage) falls through to quitAndInstall even without auth', async () => {
    const { rig, fallback } = makeLinuxRig({
      hasGraphicalAuth: false,
      downloadedFile: '/x/OpenKnowledge.AppImage',
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  test('user cancellation (pkexec 126) → recovery with friendly message, NO fallback dialog', async () => {
    const { rig, fallback } = makeLinuxRig({ hasGraphicalAuth: true, extraWindowCount: 1 });
    await Promise.resolve();
    await Promise.resolve();
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.updater.emit('error', new Error('Command pkexec exited with code 126'));
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    for (const win of rig.windows) {
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({
        version: '0.3.2',
        message: 'authorization was cancelled',
      });
    }
    expect(fallback).not.toHaveBeenCalled();
    expect(rig.dispatches).not.toContain('linux-manual-fallback-after-error' as DispatchKind);
  });

  test('retry after cancellation: the re-armed gate accepts a second relaunch-now', async () => {
    const { rig } = makeLinuxRig({ hasGraphicalAuth: true });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.updater.emit('error', new Error('Command pkexec exited with code 126'));
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(2);
  });

  test('infrastructure failure (pkexec 127) → recovery AND the fallback dialog', async () => {
    const { rig, fallback } = makeLinuxRig({ hasGraphicalAuth: true, extraWindowCount: 1 });
    await Promise.resolve();
    await Promise.resolve();
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.updater.emit('error', new Error('Command pkexec exited with code 127'));
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    for (const win of rig.windows) {
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({
        version: '0.3.2',
        message: 'Command pkexec exited with code 127',
      });
    }
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith({
      version: '0.3.2',
      installerPath: STAGED_DEB,
      packageKind: 'deb',
      command: `sudo apt install -- '${STAGED_DEB}'`,
    });
    expect(rig.dispatches).toContain('linux-manual-fallback-after-error' as DispatchKind);
  });

  test('sudo-without-tty failure (no graphical wrapper found mid-install) also offers the fallback', async () => {
    const { rig, fallback } = makeLinuxRig({ hasGraphicalAuth: true });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.updater.emit('error', new Error('Command sudo exited with code 1'));
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  test('rpm staged file produces the dnf command', async () => {
    const { rig, fallback } = makeLinuxRig({
      hasGraphicalAuth: false,
      downloadedFile: '/home/u/.cache/ok-updater/pending/ok-0.3.2.x86_64.rpm',
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(fallback).toHaveBeenCalledWith(
      expect.objectContaining({
        packageKind: 'rpm',
        command: "sudo dnf install '/home/u/.cache/ok-updater/pending/ok-0.3.2.x86_64.rpm'",
      }),
    );
  });

  test('boot with a staged update: the PERSISTED path powers the fallback before any updater event', async () => {
    const { rig, fallback } = makeLinuxRig({
      hasGraphicalAuth: false,
      emitDownloadEvent: false,
      stateStagedInstallerPath: STAGED_DEB,
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledWith({
      version: '0.3.2',
      installerPath: STAGED_DEB,
      packageKind: 'deb',
      command: `sudo apt install -- '${STAGED_DEB}'`,
    });
  });

  test('a persisted path whose file is gone falls through to quitAndInstall', async () => {
    const { rig, fallback } = makeLinuxRig({
      hasGraphicalAuth: false,
      emitDownloadEvent: false,
      stateStagedInstallerPath: STAGED_DEB,
      stagedInstallerExists: () => false,
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  test('update-downloaded persists the staged installer path alongside the banner gate', () => {
    const { rig } = makeRig({ platform: 'linux' });
    rig.updater.emit('update-downloaded', { version: '0.9.9', downloadedFile: STAGED_DEB });
    expect(rig.state.versionPendingInstall).toBe('0.9.9');
    expect(rig.state.stagedInstallerPath).toBe(STAGED_DEB);
  });

  test('stale-pending reconciliation clears the persisted staged path with the gate', () => {
    const { rig } = makeRig({
      appVersion: '0.3.2',
      versionPendingInstall: '0.3.2',
      stagedInstallerPath: STAGED_DEB,
    });
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.stagedInstallerPath).toBeNull();
  });

  test('a newer download that could not be saved: the offer names the newer file it installs', async () => {
    const { rig, fallback } = makeLinuxRig({ hasGraphicalAuth: false });
    rig.failNextPersist = true;
    rig.updater.emit('update-downloaded', { version: '0.3.3', downloadedFile: STAGED_DEB });
    rig.failNextPersist = false;
    expect(rig.state.versionPendingInstall).toBe('0.3.2');

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith(
      expect.objectContaining({ version: '0.3.3', installerPath: STAGED_DEB }),
    );
  });

  test('a newer build the click-time check staged but could not save: the offer names that build', async () => {
    const { rig, fallback } = makeLinuxRig({ hasGraphicalAuth: false });
    await Promise.resolve();
    rig.updater.checkForUpdates.mockImplementation(() => {
      rig.updater.emit('update-available', { version: '0.3.3' });
      return Promise.resolve(undefined);
    });

    const pending = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await Promise.resolve();
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    rig.failNextPersist = true;
    rig.updater.emit('update-downloaded', { version: '0.3.3', downloadedFile: STAGED_DEB });
    rig.failNextPersist = false;
    await pending;

    expect(rig.dispatches).toContain('relaunch-refresh-found-newer' as DispatchKind);
    expect(rig.state.versionPendingInstall).not.toBe('0.3.3');
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith(
      expect.objectContaining({ version: '0.3.3', installerPath: STAGED_DEB }),
    );
  });

  test('an install that fails after a newer unsaved download: the follow-up offer names the newer file', async () => {
    const { rig, fallback } = makeLinuxRig({ hasGraphicalAuth: true });
    rig.failNextPersist = true;
    rig.updater.emit('update-downloaded', { version: '0.3.3', downloadedFile: STAGED_DEB });
    rig.failNextPersist = false;
    expect(rig.state.versionPendingInstall).toBe('0.3.2');

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    rig.updater.emit('error', new Error('Command pkexec exited with code 127'));

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith(
      expect.objectContaining({ version: '0.3.3', installerPath: STAGED_DEB }),
    );
  });

  test('non-linux platforms never trigger the fallback even when wired', async () => {
    const fallback = vi.fn(() => Promise.resolve());
    const { rig } = makeRig({
      platform: 'darwin',
      versionPendingInstall: '0.3.2',
      linuxInstallSupport: {
        hasGraphicalAuth: () => false,
        showManualInstallFallback: fallback,
      },
    });
    rig.updater.emit('update-downloaded', { version: '0.3.2', downloadedFile: STAGED_DEB });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    rig.updater.emit('error', new Error('Command pkexec exited with code 127'));
    expect(fallback).not.toHaveBeenCalled();
  });
});

function liveTimerFor(clock: FakeClock, ms: number) {
  for (const entry of [...clock.timers.entries()].reverse()) {
    if (entry[1].ms === ms && entry[1].state === 'live') return entry;
  }
  throw new Error(`no live timer registered for ${ms}ms`);
}

function fireTimerFor(clock: FakeClock, ms: number): void {
  for (const timer of [...clock.timers.values()].reverse()) {
    if (timer.ms !== ms || timer.state !== 'live') continue;
    timer.state = 'fired';
    timer.cb();
    return;
  }
  throw new Error(`no live timer registered for ${ms}ms`);
}

function stageInSession(rig: TestRig, version: string): void {
  rig.updater.emit('update-available', { version });
  rig.updater.emit('update-downloaded', { version });
  rig.updater.downloadUpdate.mockClear();
}

describe('same-version download guard', () => {
  test('a re-offer of the build this session staged does not re-download', () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');

    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-already-staged' as DispatchKind);
  });

  test('the skipped offer still counts as a successful check', () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.dispatches.length = 0;

    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(rig.dispatches).toContain('check-success' as DispatchKind);
  });

  test('the FIRST offer of a session re-downloads even when state says it is staged', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2' });
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(rig.dispatches).not.toContain('download-skipped-already-staged' as DispatchKind);

    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-already-staged' as DispatchKind);

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('a genuinely newer offer still downloads', () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2' });
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(rig.dispatches).not.toContain('download-skipped-already-staged' as DispatchKind);
  });

  test('a retry after a failed download is not mistaken for an already-staged build', () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    rig.updater.emit('update-available', { version: '0.3.2' });
    rig.updater.emit('error', new Error('network died'));
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('single-flight install handoff', () => {
  test('a newer offer replaces a staged build nothing has handed to the installer', () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(rig.dispatches).not.toContain('download-skipped-install-armed' as DispatchKind);
  });

  test('on macOS a finished download does not hand the build to the installer', () => {
    const { rig } = makeRig({ versionPendingInstall: null });

    stageInSession(rig, '0.3.2');

    expect(rig.updater.autoInstallOnAppQuit).toBe(false);
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
  });

  test('once a build is handed to the installer, a newer offer does not arm a second request', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    await Promise.resolve();
    stageInSession(rig, '0.3.2');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.dispatches.length = 0;

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-install-armed' as DispatchKind);
    expect(rig.dispatches).toContain('check-success' as DispatchKind);
  });

  test('the click-time freshness check installs the newest build, not the one staged earlier', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    await Promise.resolve();
    stageInSession(rig, '0.3.2');
    rig.updater.checkForUpdates.mockImplementation(() => {
      rig.updater.emit('update-available', { version: '0.3.3' });
      return Promise.resolve(undefined);
    });

    const pending = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await Promise.resolve();
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    await pending;

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.state.attemptedInstall).toBe('0.3.3');
    expect(rig.dispatches).toContain('relaunch-refresh-found-newer' as DispatchKind);
    expect(rig.dispatches).not.toContain('download-skipped-install-armed' as DispatchKind);
  });

  test('a build that came out after the hourly check staged one is the build the click installs', async () => {
    const { rig } = makeRig({
      appVersion: '0.89.4-cloud.10828',
      buildChannel: 'cloud',
      versionPendingInstall: null,
    });
    await Promise.resolve();
    let offered = '';
    rig.updater.on('update-available', (info) => {
      offered = (info as { version: string }).version;
    });
    rig.updater.downloadUpdate.mockImplementation(() => {
      rig.updater.emit('update-downloaded', { version: offered });
      return Promise.resolve([]);
    });
    rig.updater.emit('update-available', { version: '0.89.4-cloud.11038' });
    rig.updater.emit('update-available', { version: '0.89.4-cloud.11057' });
    rig.updater.checkForUpdates.mockImplementation(() => {
      rig.updater.emit('update-available', { version: '0.89.4-cloud.11057' });
      return Promise.resolve(undefined);
    });

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.state.attemptedInstall).toBe('0.89.4-cloud.11057');
  });

  test.each(['darwin', 'win32', 'linux'] as const)(
    'on %s a newer offer still downloads',
    (platform) => {
      const { rig } = makeRig({ versionPendingInstall: null, platform });
      stageInSession(rig, '0.3.2');

      rig.updater.emit('update-available', { version: '0.3.3' });

      expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
      expect(rig.dispatches).not.toContain('download-skipped-install-armed' as DispatchKind);
    },
  );

  test.each(['darwin', 'win32', 'linux'] as const)(
    'on %s a manual check for a newer offer reports it as downloading',
    (platform) => {
      const showCheckNowResult = vi.fn(() => {});
      const { rig } = makeRig({
        appVersion: '0.3.1',
        versionPendingInstall: null,
        platform,
        showCheckNowResult,
      });
      stageInSession(rig, '0.3.2');
      showCheckNowResult.mockClear();

      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      rig.updater.emit('update-available', { version: '0.3.3' });

      expect(showCheckNowResult).toHaveBeenCalledWith({
        kind: 'available',
        currentVersion: '0.3.1',
        latestVersion: '0.3.3',
        download: 'background',
      });
    },
  );

  test.each(['win32', 'linux'] as const)(
    'on %s the same-version skip still applies',
    (platform) => {
      const { rig } = makeRig({ versionPendingInstall: null, platform });
      stageInSession(rig, '0.3.2');

      rig.updater.emit('update-available', { version: '0.3.2' });

      expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
      expect(rig.dispatches).toContain('download-skipped-already-staged' as DispatchKind);
    },
  );

  test('a manual check after the handoff names the build that will install, not the declined offer', async () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.3.1',
      versionPendingInstall: null,
      showCheckNowResult,
    });
    await Promise.resolve();
    stageInSession(rig, '0.3.2');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    showCheckNowResult.mockClear();

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'ready-to-install',
      currentVersion: '0.3.1',
      stagedVersion: '0.3.2',
      relaunch: 'installing',
    });
  });

  test('a manual check that turns up the armed build reads as ready, not downloading', () => {
    const showCheckNowResult = vi.fn(() => {});
    const { rig } = makeRig({
      appVersion: '0.3.1',
      versionPendingInstall: null,
      showCheckNowResult,
    });
    stageInSession(rig, '0.3.2');
    showCheckNowResult.mockClear();

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'ready-to-install',
      currentVersion: '0.3.1',
      stagedVersion: '0.3.2',
      relaunch: 'available',
    });
  });

  test.each(['win32', 'linux'] as const)(
    'on %s a manual check for the armed build still reads as ready',
    (platform) => {
      const showCheckNowResult = vi.fn(() => {});
      const { rig } = makeRig({
        appVersion: '0.3.1',
        versionPendingInstall: null,
        platform,
        showCheckNowResult,
      });
      stageInSession(rig, '0.3.2');
      showCheckNowResult.mockClear();

      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      rig.updater.emit('update-available', { version: '0.3.2' });

      expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
      expect(showCheckNowResult).toHaveBeenCalledWith({
        kind: 'ready-to-install',
        currentVersion: '0.3.1',
        stagedVersion: '0.3.2',
        relaunch: 'available',
      });
    },
  );

  test.each(['win32', 'linux'] as const)(
    'on %s a relaunch that cannot restore its state releases the arm',
    async (platform) => {
      const { rig } = makeRig({ versionPendingInstall: null, platform });
      stageInSession(rig, '0.3.2');
      rig.updater.quitAndInstall = vi.fn(() => {
        rig.failNextPersist = true;
        throw new Error('installer refused the handoff');
      });

      await expect(
        Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
      ).rejects.toThrow('installer refused the handoff');
      expect(rig.state.versionPendingInstall).toBeNull();
      rig.failNextPersist = false;
      rig.updater.downloadUpdate.mockClear();

      rig.updater.emit('update-available', { version: '0.3.2' });

      expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    },
  );

  test('on macOS a watchdog fire that cannot restore KEEPS the arm', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.failNextPersist = true;
    fireTimerFor(rig.clock, MACOS_RELAUNCH_WATCHDOG_MS);
    rig.failNextPersist = false;
    expect(rig.dispatches).toContain('relaunch-watchdog-fired' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBeNull();
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-install-armed' as DispatchKind);
  });

  test('on macOS a quitAndInstall throw that cannot restore KEEPS the arm', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.updater.quitAndInstall = vi.fn(() => {
      rig.failNextPersist = true;
      throw new Error('squirrel refused the handoff');
    });

    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow('squirrel refused the handoff');
    rig.failNextPersist = false;
    expect(rig.state.versionPendingInstall).toBeNull();
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-install-armed' as DispatchKind);
  });

  test('on macOS an in-flight error that cannot restore KEEPS the arm', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.failNextPersist = true;
    rig.updater.emit('error', new Error('install failed'));
    rig.failNextPersist = false;
    expect(rig.dispatches).toContain('relaunch-error-event' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBeNull();
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-install-armed' as DispatchKind);
  });

  test('a relaunch that fails but DOES restore its state keeps the arm', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.updater.quitAndInstall = vi.fn(() => {
      throw new Error('squirrel refused the handoff');
    });

    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow('squirrel refused the handoff');
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-already-staged' as DispatchKind);
  });

  test('a download that never staged leaves the next offer free to arm', () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    rig.updater.emit('update-available', { version: '0.3.2' });
    rig.updater.emit('error', new Error('network died'));
    rig.updater.downloadUpdate.mockClear();

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('macOS quit hands the newest staged build to the installer', () => {
  test('offline at the click, the failed freshness check still installs the newest download', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    await Promise.resolve();
    stageInSession(rig, '0.3.2');
    rig.updater.emit('update-available', { version: '0.3.3' });
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    rig.updater.checkForUpdates.mockImplementation(() =>
      rejectAfterErrorEvent(rig.updater, new Error('net::ERR_INTERNET_DISCONNECTED')),
    );

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.state.attemptedInstall).toBe('0.3.3');
  });

  test('offline at quit, the handoff asks the network nothing and installs the newest download', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    await Promise.resolve();
    stageInSession(rig, '0.3.2');
    rig.updater.emit('update-available', { version: '0.3.3' });
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    rig.updater.checkForUpdates.mockClear();

    await plainQuit(handle);

    expect(rig.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(rig.native.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.state.attemptedInstall).toBe('0.3.3');
    expect(rig.state.attemptedInstallHandoffAt).toBe(rig.now.getTime());
  });

  test('a plain quit hands over the build staged last and commits its install', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.updater.emit('update-available', { version: '0.3.3' });
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    expect(rig.native.checkForUpdates).not.toHaveBeenCalled();

    await plainQuit(handle);

    expect(rig.native.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.state.attemptedInstall).toBe('0.3.3');
    expect(rig.state.attemptedInstallHandoffAt).toBe(rig.now.getTime());
    expect(rig.dispatches).toContain('quit-handoff' as DispatchKind);
  });

  test('a build staged while updates were off is committed when the quit hands it over', async () => {
    const { rig, handle } = makeRig({ deviceFile: 'updates: {mode: manual}' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.changeMode('automatic');
    expect(rig.state.attemptedInstall).toBeNull();

    await plainQuit(handle);

    expect(rig.state.attemptedInstall).toBe('0.3.2');
    expect(rig.state.attemptedInstallHandoffAt).toBe(rig.now.getTime());
  });

  test('once the quit has handed a build over, a newer offer is declined', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    await handle.handOffForQuit();

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-install-armed' as DispatchKind);
  });

  test('an installer error leaves the quit uncommitted so the next launch offers it again', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.native.checkForUpdates.mockImplementation(() => {
      rig.native.emit('error');
    });

    await plainQuit(handle);

    expect(rig.state.attemptedInstallHandoffAt).toBeNull();
    expect(rig.dispatches).toContain('quit-handoff-failed' as DispatchKind);
  });

  test('an installer error frees the session to stage a newer build and hand it over at the next quit', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.native.checkForUpdates.mockImplementationOnce(() => {
      rig.native.emit('error', new Error('signature rejected'));
    });
    await plainQuit(handle);

    rig.updater.emit('update-available', { version: '0.3.3' });
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    await plainQuit(handle);

    expect(rig.updater.downloadUpdate).toHaveBeenCalled();
    expect(rig.native.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(rig.state.attemptedInstall).toBe('0.3.3');
    expect(rig.state.attemptedInstallHandoffAt).toBe(rig.now.getTime());
  });

  test('a failed handoff logs what ended it and how long it took against the budget', async () => {
    const err = new Error('signature rejected');
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.native.checkForUpdates.mockImplementation(() => {
      rig.native.emit('error', err);
    });

    await handle.handOffForQuit();

    expect(rig.logger.warn).toHaveBeenCalledWith(
      'quit did not hand the staged build to the installer — it is offered again',
      {
        version: '0.3.2',
        outcome: 'installer-error',
        elapsedMs: 0,
        budgetMs: MACOS_QUIT_HANDOFF_MS,
        err,
      },
    );
  });

  test('once a quit has handed a build over, a later quit asks the installer nothing more', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');

    await handle.handOffForQuit();
    await handle.handOffForQuit();

    expect(rig.native.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test('an installer that may still arm after the budget keeps newer builds out of the session', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.native.checkForUpdates.mockImplementation(() => {});
    const quitting = handle.handOffForQuit();
    fireTimerFor(rig.clock, MACOS_QUIT_HANDOFF_MS);
    await quitting;

    rig.updater.emit('update-available', { version: '0.3.3' });

    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'quit did not hand the staged build to the installer — it is offered again',
      expect.objectContaining({ outcome: 'timed-out', budgetMs: MACOS_QUIT_HANDOFF_MS }),
    );
  });

  test('an installer that never answers releases the quit after its budget', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.native.checkForUpdates.mockImplementation(() => {});

    const quitting = handle.handOffForQuit();
    fireTimerFor(rig.clock, MACOS_QUIT_HANDOFF_MS);
    await quitting;

    expect(rig.dispatches).toContain('quit-handoff-failed' as DispatchKind);
  });

  test.each([
    {
      label: 'install-on-quit is suppressed',
      setup: (h: ReturnType<typeof startAutoUpdater>) => h.suppressAutoInstallOnQuit(),
    },
    { label: 'nothing was staged this session', setup: () => {}, stage: false },
  ])('nothing is handed over when $label', async ({ setup, stage = true }) => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    if (stage) stageInSession(rig, '0.3.2');
    setup(handle);

    await handle.handOffForQuit();

    expect(rig.native.checkForUpdates).not.toHaveBeenCalled();
  });

  test.each(['win32', 'linux'] as const)(
    'on %s the quit hands nothing to Squirrel',
    async (platform) => {
      const { rig, handle } = makeRig({ versionPendingInstall: null, platform });
      stageInSession(rig, '0.3.2');

      await handle.handOffForQuit();

      expect(rig.native.checkForUpdates).not.toHaveBeenCalled();
    },
  );
});

describe('click-gated freshness check', () => {
  test('nothing newer → installs the staged build', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.checkForUpdates).toHaveBeenCalled();
    expect(rig.dispatches).toContain('relaunch-refresh-up-to-date' as DispatchKind);
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('every window is told the click is fetching before the wait begins', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      extraWindowCount: 2,
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    for (const win of rig.windows) {
      const fetching = win.filter((c) => c.channel === 'ok:update:fetching-latest');
      expect(fetching).toHaveLength(1);
      expect(fetching[0]?.payload).toEqual({ version: '0.3.2' });
    }
  });

  test('a newer build found at click time is installed instead of the staged one', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2' });
    await Promise.resolve();
    rig.updater.checkForUpdates.mockImplementation(() => {
      rig.updater.emit('update-available', { version: '0.3.3' });
      return Promise.resolve(undefined);
    });

    const pending = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await Promise.resolve();
    expect(rig.dispatches).toContain('relaunch-refresh-found-newer' as DispatchKind);
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();

    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    await pending;

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.state.attemptedInstall).toBe('0.3.3');
  });

  test('a click landing mid-stage waits instead of installing over the write', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2' });
    rig.updater.emit('update-available', { version: '0.3.3' });

    const pending = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await Promise.resolve();
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('relaunch-awaited-in-flight-staging' as DispatchKind);

    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    await pending;

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('a stage that errors out releases the click rather than stranding it', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    rig.updater.emit('update-available', { version: '0.3.3' });

    const pending = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await Promise.resolve();
    rig.updater.emit('error', new Error('download died'));
    await pending;

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('darwin: a pending build this session never staged is dropped, not handed to quitAndInstall', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.78.0-cloud.3',
      attemptedInstall: '0.78.0-cloud.3',
      attemptedInstallSurfacedCount: 1,
      appVersion: '0.77.1-cloud.436',
      lastSeenVersion: '0.77.1-cloud.436',
      extraWindowCount: 1,
    });

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.checkForUpdates).toHaveBeenCalled();
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('relaunch-not-staged' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.attemptedInstall).toBeNull();
    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:relaunching')).toHaveLength(0);
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toMatchObject({
        version: '0.78.0-cloud.3',
        dismissPending: true,
      });
    }

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  test('darwin: a pending build restored from disk installs once the click-time check re-stages it', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2' });
    await Promise.resolve();
    rig.updater.checkForUpdates.mockImplementation(() => {
      rig.updater.emit('update-available', { version: '0.3.2' });
      return Promise.resolve(undefined);
    });

    const pending = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await Promise.resolve();
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await pending;

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('linux: a pending build restored from disk still installs from its staged installer', async () => {
    const { rig } = makeRig({ platform: 'linux', versionPendingInstall: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('a newer build that never finishes downloading drops the unstaged offer on the timeout', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2' });
    rig.updater.emit('update-available', { version: '0.3.3' });

    const pending = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await Promise.resolve();
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();

    fireTimerFor(rig.clock, RELAUNCH_REFRESH_DOWNLOAD_MS);
    await pending;

    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('relaunch-not-staged' as DispatchKind);
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunching')).toHaveLength(0);
    expect(rig.state.versionPendingInstall).toBeNull();
  });

  test('a staged build that vanishes during the check clears the fetching card', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      extraWindowCount: 2,
    });
    await Promise.resolve();
    rig.updater.checkForUpdates.mockImplementation(() => {
      rig.state = { ...rig.state, versionPendingInstall: null };
      return Promise.resolve(undefined);
    });

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    for (const win of rig.windows) {
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({
        version: '0.3.2',
        reason: 'no-longer-pending',
        dismissPending: true,
      });
      expect(win.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(0);
    }
  });

  test('a check that never reports back falls through on the timeout', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    await Promise.resolve();
    rig.updater.checkForUpdates.mockImplementation(() => new Promise(() => {}));

    const pending = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await Promise.resolve();
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();

    fireTimerFor(rig.clock, RELAUNCH_REFRESH_CHECK_MS);
    await pending;

    expect(rig.dispatches).toContain('relaunch-refresh-timed-out' as DispatchKind);
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe('the commit flag releases on every path that re-offers the click', () => {
  test('a persist failure leaves the banner clickable again', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    rig.failNextPersist = true;

    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow('could not save the update state');
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();

    rig.failNextPersist = false;
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('a relaunch failure that restores cleanly does NOT ask to clear the card', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    rig.updater.emit('error', new Error('ShipIt swap failed'));

    const failed = rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed');
    expect(failed).toHaveLength(1);
    expect(
      (failed[0]?.payload as { dismissPending?: boolean } | undefined)?.dismissPending,
    ).toBeUndefined();
    expect(rig.captured.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
  });

  test('a persist failure rejects the click rather than resolving it', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', stagedInSession: '0.3.2' });
    rig.failNextPersist = true;

    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow();
  });

  test('a persist failure re-arms the banner in EVERY window, not just the clicked one', async () => {
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      extraWindowCount: 2,
    });
    rig.failNextPersist = true;

    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow();

    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:fetching-latest')).toHaveLength(1);
      const rearm = win.filter((c) => c.channel === 'ok:update:downloaded');
      expect(rearm).toHaveLength(1);
      expect(rearm[0]?.payload).toEqual({ version: '0.3.2' });
      const failed = win.filter((c) => c.channel === 'ok:update:relaunch-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toEqual({
        version: '0.3.2',
        message: 'could not save the update state',
      });
    }
  });

  test('the linux no-graphical-auth preflight leaves the banner clickable again', async () => {
    const hasGraphicalAuth = vi.fn(() => false);
    const { rig } = makeRig({
      platform: 'linux',
      versionPendingInstall: '0.3.2',
      linuxInstallSupport: {
        hasGraphicalAuth,
        showManualInstallFallback: vi.fn(() => Promise.resolve()),
      },
    });
    rig.updater.emit('update-downloaded', {
      version: '0.3.2',
      downloadedFile: '/home/u/.cache/ok-updater/pending/ok_0.3.2_arm64.deb',
    });

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();

    hasGraphicalAuth.mockReturnValue(true);
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe('post-update quiet window', () => {
  test('a banner arriving right after an update is held, not dropped', () => {
    const { rig, handle } = makeRig({ lastSeenVersion: '0.3.0', appVersion: '0.3.1' });

    rig.updater.emit('update-downloaded', { version: '0.3.2' });

    expect(rig.captured.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(0);
    expect(rig.dispatches).toContain('toast-a-deferred-post-update-quiet' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(handle.getPendingUpdate()).toBeNull();

    fireTimerFor(rig.clock, POST_UPDATE_QUIET_MS);

    expect(rig.captured.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
    expect(rig.dispatches).toContain('toast-a-quiet-window-elapsed' as DispatchKind);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('an update downloaded while its banner is held still installs on quit until suppressed', () => {
    const { handle, rig } = makeRig({ lastSeenVersion: '0.3.0', appVersion: '0.3.1' });
    expect(handle.installsOnQuit()).toBe(false);
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(handle.getPendingUpdate()).toBeNull();
    expect(handle.installsOnQuit()).toBe(true);
    handle.suppressAutoInstallOnQuit();
    expect(handle.installsOnQuit()).toBe(false);
  });

  test('a fresh install does not arm it', () => {
    const { handle } = makeRig({
      lastSeenVersion: null,
      appVersion: '0.3.1',
      versionPendingInstall: '0.3.2',
    });
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('a plain relaunch on the same version does not arm it', () => {
    const { handle } = makeRig({
      lastSeenVersion: '0.3.1',
      appVersion: '0.3.1',
      versionPendingInstall: '0.3.2',
    });
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('a build staged by an earlier session is held while the window runs', () => {
    const { rig, handle } = makeRig({
      lastSeenVersion: '0.3.0',
      appVersion: '0.3.1',
      versionPendingInstall: '0.3.2',
    });
    expect(handle.getPendingUpdate()).toBeNull();

    rig.now = new Date(rig.now.getTime() + POST_UPDATE_QUIET_MS);

    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('linux does not arm it — the banner there is the only install route', () => {
    const { rig, handle } = makeRig({
      platform: 'linux',
      lastSeenVersion: '0.3.0',
      appVersion: '0.3.1',
    });

    rig.updater.emit('update-downloaded', { version: '0.3.2' });

    expect(rig.captured.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
    expect(rig.dispatches).not.toContain('toast-a-deferred-post-update-quiet' as DispatchKind);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('outside the window the banner fires immediately, as before', () => {
    const { rig, handle } = makeRig({ lastSeenVersion: '0.3.1', appVersion: '0.3.1' });

    rig.updater.emit('update-downloaded', { version: '0.3.2' });

    expect(rig.captured.filter((c) => c.channel === 'ok:update:downloaded')).toHaveLength(1);
    expect(rig.dispatches).toContain('update-downloaded-toast-a' as DispatchKind);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });
});

function downloadedBroadcasts(sends: CapturedSend[]): unknown[] {
  return sends.filter((c) => c.channel === 'ok:update:downloaded').map((c) => c.payload);
}

async function settleAsyncWork(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Update Ready dialog offers Quit and Restart', () => {
  test('choosing Quit and Restart installs through the same path as the in-app Relaunch', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('relaunch' as const));
    const prepareForRelaunch = vi.fn(() => {});
    const { rig } = makeRig({
      versionPendingInstall: null,
      showCheckNowResult,
      prepareForRelaunch,
      extraWindowCount: 1,
    });
    stageInSession(rig, '0.3.2');

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await settleAsyncWork();

    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'ready-to-install',
      currentVersion: '0.3.1',
      stagedVersion: '0.3.2',
      relaunch: 'available',
    });
    expect(rig.logger.info).toHaveBeenCalledWith('check-now result dialog answered', {
      kind: 'ready-to-install',
      choice: 'relaunch',
    });
    expect(rig.dispatches).toContain('check-now-relaunch-chosen' as DispatchKind);
    expect(prepareForRelaunch).toHaveBeenCalledTimes(1);
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.state.attemptedInstall).toBe('0.3.2');
    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:relaunching')).toHaveLength(1);
    }
    expect(rig.dispatches).toContain('relaunch-now' as DispatchKind);
    expect(rig.logger.error).not.toHaveBeenCalled();
  });

  test.each([
    { block: 'cloud-drain-incomplete' as const, label: 'Cloud sync has not confirmed it stopped' },
    { block: 'cloud-recovery-held' as const, label: 'Cloud sync holds unsaved edits' },
  ])(
    'with no window open, a Quit and Restart blocked because $label shows why',
    async ({ block }) => {
      const showCheckNowResult = vi.fn(() => Promise.resolve('relaunch' as const));
      const { rig } = makeRig({
        versionPendingInstall: null,
        showCheckNowResult,
        prepareForInstall: async () => block,
        windowless: true,
      });
      stageInSession(rig, '0.3.2');

      rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
      rig.updater.emit('update-available', { version: '0.3.2' });
      await settleAsyncWork();

      expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
      expect(showCheckNowResult).toHaveBeenCalledTimes(2);
      expect(showCheckNowResult).toHaveBeenLastCalledWith({
        kind: 'relaunch-failed',
        stagedVersion: '0.3.2',
        reason: block,
      });
    },
  );

  test('with no window open, a Quit and Restart for a build no longer pending says so', async () => {
    const showCheckNowResult = vi.fn((result: { kind: string }) => {
      if (result.kind === 'ready-to-install') {
        rig.state = { ...rig.state, versionPendingInstall: null };
      }
      return Promise.resolve('relaunch' as const);
    });
    const { rig } = makeRig({ versionPendingInstall: null, showCheckNowResult, windowless: true });
    stageInSession(rig, '0.3.2');

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await settleAsyncWork();

    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(showCheckNowResult).toHaveBeenLastCalledWith({
      kind: 'relaunch-failed',
      stagedVersion: '0.3.2',
      reason: 'no-longer-pending',
    });
  });

  test('with a window open, a blocked Quit and Restart is left to the in-app notice', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('relaunch' as const));
    const { rig } = makeRig({
      versionPendingInstall: null,
      showCheckNowResult,
      prepareForInstall: async () => 'cloud-drain-incomplete',
    });
    stageInSession(rig, '0.3.2');

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await settleAsyncWork();

    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(rig.captured).toContainEqual({
      channel: 'ok:update:relaunch-failed',
      payload: { version: '0.3.2', reason: 'cloud-drain-incomplete' },
    });
  });

  test('choosing Later logs the answer and leaves the staged build alone', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('dismiss' as const));
    const { rig } = makeRig({ versionPendingInstall: null, showCheckNowResult });
    stageInSession(rig, '0.3.2');

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await settleAsyncWork();

    expect(showCheckNowResult).toHaveBeenCalledTimes(1);
    expect(rig.logger.info).toHaveBeenCalledWith('check-now result dialog answered', {
      kind: 'ready-to-install',
      choice: 'dismiss',
    });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunching')).toHaveLength(0);
    expect(rig.dispatches).not.toContain('check-now-relaunch-chosen' as DispatchKind);
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.logger.error).not.toHaveBeenCalled();
  });

  test('a relaunch answer to any other verdict is ignored, even with a build staged', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('relaunch' as const));
    const { rig } = makeRig({ versionPendingInstall: null, showCheckNowResult });
    stageInSession(rig, '0.3.2');

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-not-available', { version: '0.3.1' });
    await settleAsyncWork();

    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'not-available',
      currentVersion: '0.3.1',
    });
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.dispatches).not.toContain('check-now-relaunch-chosen' as DispatchKind);
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  test('a dialog that rejects logs the dialog failure and installs nothing', async () => {
    const dialogError = new Error('dialog torn down');
    const showCheckNowResult = vi.fn(() => Promise.reject(dialogError));
    const { rig } = makeRig({ versionPendingInstall: null, showCheckNowResult });
    stageInSession(rig, '0.3.2');

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await settleAsyncWork();

    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.logger.error).toHaveBeenCalledTimes(1);
    expect(rig.logger.error).toHaveBeenCalledWith('check-now result dialog failed', {
      err: dialogError,
      kind: 'ready-to-install',
    });
    expect(rig.logger.info).not.toHaveBeenCalledWith(
      'check-now result dialog answered',
      expect.anything(),
    );
  });

  test('a failed Quit and Restart logs the relaunch failure and re-arms the card', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('relaunch' as const));
    const { rig } = makeRig({ versionPendingInstall: null, showCheckNowResult });
    stageInSession(rig, '0.3.2');
    const handoffError = new Error('squirrel refused the handoff');
    rig.updater.quitAndInstall = vi.fn(() => {
      throw handoffError;
    });
    rig.captured.length = 0;

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await settleAsyncWork();

    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.dispatches).toContain('relaunch-failed-rearm' as DispatchKind);
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(1);
    expect(rig.logger.info).toHaveBeenCalledWith('check-now result dialog answered', {
      kind: 'ready-to-install',
      choice: 'relaunch',
    });
    expect(rig.logger.error).toHaveBeenCalledTimes(1);
    expect(rig.logger.error).toHaveBeenCalledWith(
      'check-now Update Ready dialog Quit and Restart failed',
      { err: handoffError, stagedVersion: '0.3.2' },
    );
  });
});

describe('a manual check that finds the staged build re-offers the card', () => {
  test('re-broadcasts ok:update:downloaded to every window', () => {
    const { rig } = makeRig({ versionPendingInstall: null, extraWindowCount: 1 });
    stageInSession(rig, '0.3.2');
    for (const win of rig.windows) win.length = 0;

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });

    for (const win of rig.windows) {
      expect(downloadedBroadcasts(win)).toEqual([{ version: '0.3.2' }]);
    }
    expect(rig.dispatches).toContain('check-now-ready-reoffered' as DispatchKind);
  });

  test('does not re-offer, or offer Quit and Restart, while the click-time freshness check runs', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('relaunch' as const));
    const { rig } = makeRig({ versionPendingInstall: null, showCheckNowResult });
    await Promise.resolve();
    stageInSession(rig, '0.3.2');
    rig.updater.checkForUpdates.mockImplementation(() => new Promise(() => {}));
    const relaunch = Promise.resolve(
      rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' }),
    );
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.captured.length = 0;

    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'ready-to-install',
      currentVersion: '0.3.1',
      stagedVersion: '0.3.2',
      relaunch: 'installing',
    });
    expect(rig.logger.info).toHaveBeenCalledWith(
      'check-now found the staged build but withholds Quit and Restart',
      { stagedVersion: '0.3.2', reason: 'installing', pendingVersion: '0.3.2' },
    );
    expect(downloadedBroadcasts(rig.captured)).toEqual([]);
    expect(rig.dispatches).not.toContain('check-now-ready-reoffered' as DispatchKind);

    await relaunch;
    await settleAsyncWork();
    expect(rig.dispatches).not.toContain('check-now-relaunch-chosen' as DispatchKind);
    expect(rig.dispatches).not.toContain('relaunch-double-invoke-blocked' as DispatchKind);
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('does not re-offer while the post-update quiet window holds the card', () => {
    const showCheckNowResult = vi.fn(() => undefined);
    const { rig } = makeRig({
      lastSeenVersion: '0.3.0',
      appVersion: '0.3.1',
      versionPendingInstall: null,
      showCheckNowResult,
    });
    stageInSession(rig, '0.3.2');
    rig.captured.length = 0;

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'ready-to-install',
      currentVersion: '0.3.1',
      stagedVersion: '0.3.2',
      relaunch: 'available',
    });
    expect(downloadedBroadcasts(rig.captured)).toEqual([]);
    expect(rig.dispatches).not.toContain('check-now-ready-reoffered' as DispatchKind);
  });

  test('withholds Quit and Restart once the pending install was dropped', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('relaunch' as const));
    const { rig } = makeRig({ versionPendingInstall: null, showCheckNowResult });
    stageInSession(rig, '0.3.2');
    rig.updater.quitAndInstall = vi.fn(() => {
      rig.failNextPersist = true;
      throw new Error('squirrel refused the handoff');
    });
    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow('squirrel refused the handoff');
    rig.failNextPersist = false;
    rig.updater.quitAndInstall = vi.fn();
    rig.captured.length = 0;

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.3' });
    await settleAsyncWork();

    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'ready-to-install',
      currentVersion: '0.3.1',
      stagedVersion: '0.3.2',
      relaunch: 'not-pending',
    });
    expect(rig.logger.info).toHaveBeenCalledWith(
      'check-now found the staged build but withholds Quit and Restart',
      { stagedVersion: '0.3.2', reason: 'not-pending', pendingVersion: null },
    );
    expect(downloadedBroadcasts(rig.captured)).toEqual([]);
    expect(rig.dispatches).not.toContain('check-now-ready-reoffered' as DispatchKind);
    expect(rig.dispatches).not.toContain('check-now-relaunch-chosen' as DispatchKind);
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  test('Quit and Restart after the pending install was dropped behind the open dialog tells the user', async () => {
    let answer: (choice: 'relaunch' | 'dismiss') => void = () => {};
    const showCheckNowResult = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<'relaunch' | 'dismiss'>();
      answer = resolve;
      return promise;
    });
    const { rig } = makeRig({
      versionPendingInstall: null,
      showCheckNowResult,
      extraWindowCount: 1,
    });
    stageInSession(rig, '0.3.2');
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(showCheckNowResult).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'ready-to-install', relaunch: 'available' }),
    );
    rig.updater.quitAndInstall = vi.fn(() => {
      rig.failNextPersist = true;
      throw new Error('squirrel refused the handoff');
    });
    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow('squirrel refused the handoff');
    rig.failNextPersist = false;
    expect(rig.state.versionPendingInstall).toBeNull();
    rig.updater.quitAndInstall = vi.fn();
    for (const win of rig.windows) win.length = 0;

    answer('relaunch');
    await settleAsyncWork();

    expect(rig.dispatches).toContain('check-now-relaunch-chosen' as DispatchKind);
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    for (const win of rig.windows) {
      expect(win.filter((c) => c.channel === 'ok:update:relaunch-failed')).toEqual([
        {
          channel: 'ok:update:relaunch-failed',
          payload: {
            version: '0.3.2',
            reason: 'no-longer-pending',
            dismissPending: true,
          },
        },
      ]);
    }
    expect(rig.logger.warn).toHaveBeenCalledWith(
      'relaunch-now invoked without versionPendingInstall — ignoring',
      { requestedVersion: '0.3.2' },
    );
  });

  test('an in-app Relaunch with no pending install tells the user instead of doing nothing', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toEqual([
      {
        channel: 'ok:update:relaunch-failed',
        payload: {
          version: '',
          reason: 'no-longer-pending',
          dismissPending: true,
        },
      },
    ]);
  });

  test('an ordinary available verdict does not broadcast the card', () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    rig.captured.length = 0;

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(downloadedBroadcasts(rig.captured)).toEqual([]);
  });
});

describe('getPendingUpdate decides whether the ready card is on offer', () => {
  test('is null before anything downloads', () => {
    const { handle } = makeRig({ versionPendingInstall: null });
    expect(handle.getPendingUpdate()).toBeNull();
  });

  test('offers a build staged by an earlier session that this session never broadcast', () => {
    const { rig, handle } = makeRig({ versionPendingInstall: '0.3.2' });
    expect(downloadedBroadcasts(rig.captured)).toEqual([]);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('offers a fresh download', () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('keeps offering a build whose re-download was deduped', () => {
    const { rig, handle } = makeRig({ versionPendingInstall: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.dispatches).toContain('update-downloaded-deduped' as DispatchKind);
    expect(downloadedBroadcasts(rig.captured)).toEqual([]);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('offers the boot re-offer of a handoff that never committed', () => {
    const { rig, handle } = makeRig({
      versionPendingInstall: null,
      attemptedInstall: '0.3.2',
      versionPendingInstallStagedAt: COMMITTED_LONG_AGO,
    });
    expect(rig.dispatches).toContain('install-never-committed-reoffered' as DispatchKind);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('is null once the running build has caught up with the persisted one', () => {
    const { handle } = makeRig({ versionPendingInstall: '0.3.1', appVersion: '0.3.1' });
    expect(handle.getPendingUpdate()).toBeNull();
  });

  test('is null once the relaunch commits', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(handle.getPendingUpdate()).toBeNull();
  });

  test('is null while the click-time freshness check runs, with the build still persisted', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    await Promise.resolve();
    stageInSession(rig, '0.3.2');
    rig.updater.checkForUpdates.mockImplementation(() => new Promise(() => {}));
    const relaunch = Promise.resolve(
      rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' }),
    );

    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(handle.getPendingUpdate()).toBeNull();
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();

    fireTimerFor(rig.clock, RELAUNCH_REFRESH_CHECK_MS);
    await relaunch;
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('offers the build again after a relaunch failure re-arms the card', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.updater.quitAndInstall = vi.fn(() => {
      throw new Error('squirrel refused the handoff');
    });
    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow('squirrel refused the handoff');
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('is null after a relaunch failure that drops the pending install', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    rig.updater.quitAndInstall = vi.fn(() => {
      rig.failNextPersist = true;
      throw new Error('squirrel refused the handoff');
    });
    await expect(
      Promise.resolve(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })),
    ).rejects.toThrow('squirrel refused the handoff');
    rig.failNextPersist = false;
    expect(
      rig.captured.some(
        (c) =>
          c.channel === 'ok:update:relaunch-failed' &&
          (c.payload as { dismissPending?: boolean }).dismissPending === true,
      ),
    ).toBe(true);
    expect(handle.getPendingUpdate()).toBeNull();
  });

  test('is null after the staged build vanishes during the freshness check', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    await Promise.resolve();
    stageInSession(rig, '0.3.2');
    rig.updater.checkForUpdates.mockImplementation(() => {
      rig.state = { ...rig.state, versionPendingInstall: null };
      return Promise.resolve(undefined);
    });

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(handle.getPendingUpdate()).toBeNull();
  });

  test('tracks the newest build when a newer one replaces the staged one', () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null, platform: 'win32' });
    stageInSession(rig, '0.3.2');
    stageInSession(rig, '0.3.3');
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.3' });
  });
});

function makeReloadableWebContents(): {
  webContents: UpdateNoticeReplayTarget;
  sent: CapturedSend[];
  reload: () => void;
} {
  const emitter = new EventEmitter();
  const sent: CapturedSend[] = [];
  return {
    sent,
    webContents: {
      send: (channel: string, ...args: unknown[]) => {
        sent.push({ channel, payload: args[0] });
      },
      on: (event, listener) => emitter.on(event, listener),
      once: (event, listener) => emitter.once(event, listener),
      removeListener: (event, listener) => emitter.removeListener(event, listener),
    },
    reload: () => {
      sent.length = 0;
      emitter.emit('did-finish-load');
    },
  };
}

describe('a reloaded window gets the ready card back on every offer route', () => {
  const routes: Array<[string, () => ReturnType<typeof startAutoUpdater>]> = [
    [
      'a fresh download this session',
      () => {
        const { rig, handle } = makeRig({ versionPendingInstall: null });
        stageInSession(rig, '0.3.2');
        return handle;
      },
    ],
    [
      'the boot re-offer of a handoff that never committed',
      () => {
        const { rig, handle } = makeRig({
          versionPendingInstall: null,
          attemptedInstall: '0.3.2',
          versionPendingInstallStagedAt: COMMITTED_LONG_AGO,
        });
        expect(rig.dispatches).toContain('install-never-committed-reoffered' as DispatchKind);
        return handle;
      },
    ],
    [
      'a build staged by an earlier session and never broadcast this session',
      () => {
        const { rig, handle } = makeRig({ versionPendingInstall: '0.3.2' });
        expect(downloadedBroadcasts(rig.captured)).toEqual([]);
        return handle;
      },
    ],
  ];

  test.each(routes)('%s', (_route, boot) => {
    const handle = boot();
    const win = makeReloadableWebContents();
    replayUpdateNoticesOnEveryLoad(win.webContents, () => handle);

    for (let load = 0; load < 3; load++) {
      win.reload();
      expect(downloadedBroadcasts(win.sent)).toEqual([{ version: '0.3.2' }]);
    }
  });

  test('a reload after the install commits brings no card back', async () => {
    const { rig, handle } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    const win = makeReloadableWebContents();
    replayUpdateNoticesOnEveryLoad(win.webContents, () => handle);
    win.reload();
    expect(downloadedBroadcasts(win.sent)).toEqual([{ version: '0.3.2' }]);

    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    win.reload();

    expect(downloadedBroadcasts(win.sent)).toEqual([]);
  });
});

describe('startAutoUpdater: open-knowledge-cloud update asks the running app', () => {
  const settleLaunchCheck = () => new Promise((resolve) => setImmediate(resolve));
  const offers = (rig: TestRig, version: string) =>
    rig.updater.checkForUpdates.mockImplementation(async () => {
      rig.updater.emit('update-available', { version });
    });

  test('--check reports a newer build without relaunching', async () => {
    const { rig, handle } = makeRig();
    await settleLaunchCheck();
    offers(rig, '0.3.2');
    expect(await handle.updateFromCli(false)).toEqual({
      current: '0.3.1',
      available: '0.3.2',
      action: 'available',
      channel: 'latest',
    });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  test('reports up to date when the feed offers nothing newer', async () => {
    const { rig, handle } = makeRig();
    await settleLaunchCheck();
    rig.updater.checkForUpdates.mockImplementation(async () => {
      rig.updater.emit('update-not-available', { version: '0.3.1' });
    });
    expect(await handle.updateFromCli(true)).toEqual({
      current: '0.3.1',
      available: null,
      action: 'up-to-date',
      channel: 'latest',
    });
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  test.each([
    {
      channel: 'cloud',
      appVersion: '0.77.0-cloud.2',
      manualDownloadUrl: 'https://openknowledge.ai/download/cloud',
      message:
        'No OpenKnowledge Cloud release is listed among the newest releases, so this check cannot tell whether a newer build exists. Download the latest version from https://openknowledge.ai/download/cloud.',
    },
    {
      channel: 'beta',
      appVersion: '1.0.3-beta.2',
      manualDownloadUrl: 'https://github.com/inkeep/openknowledge/releases',
      message:
        'No OpenKnowledge Beta release is listed among the newest releases, so this check cannot tell whether a newer build exists. Download the latest version from https://github.com/inkeep/openknowledge/releases.',
    },
  ] as const)(
    'a $channel check whose releases feed lists none of its releases names that app and its download page',
    async ({ channel, appVersion, manualDownloadUrl, message }) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      onTestFinished(() => vi.unstubAllEnvs());
      const buildChannel = channel === 'cloud' ? 'cloud' : 'beta';
      const { rig, handle } = makeRig({ appVersion, buildChannel, manualDownloadUrl });
      await settleLaunchCheck();
      const error = Object.assign(new Error('No published versions on GitHub'), {
        code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
      });
      rig.updater.checkForUpdates.mockImplementation(() =>
        rejectAfterErrorEvent(rig.updater, error),
      );
      expect(await handle.updateFromCli(false)).toEqual({
        current: appVersion,
        available: null,
        action: 'failed',
        channel: buildChannel,
        message,
      });
    },
  );

  test('a failed check is reported as failed, not up to date', async () => {
    const { rig, handle } = makeRig();
    await settleLaunchCheck();
    rig.updater.checkForUpdates.mockImplementation(() =>
      rejectAfterErrorEvent(rig.updater, new Error('offline')),
    );
    expect(await handle.updateFromCli(true)).toEqual({
      current: '0.3.1',
      available: null,
      action: 'failed',
      channel: 'latest',
      message: UPDATE_CHECK_FAILED_MESSAGE,
    });
  });

  test('installs a build staged this session by relaunching', async () => {
    const { rig, handle } = makeRig({ stagedInSession: '0.3.2' });
    await settleLaunchCheck();
    expect(await handle.updateFromCli(true)).toMatchObject({
      action: 'installing',
      available: '0.3.2',
    });
    await vi.waitFor(() => expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1));
  });

  test('downloads a newer build, then relaunches once it is staged', async () => {
    const { rig, handle } = makeRig();
    await settleLaunchCheck();
    offers(rig, '0.3.2');
    expect(await handle.updateFromCli(true)).toMatchObject({
      action: 'installing',
      available: '0.3.2',
    });
    expect(rig.updater.downloadUpdate).toHaveBeenCalled();
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    rig.updater.checkForUpdates.mockImplementation(async () => undefined);
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await vi.waitFor(() => expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1));
  });

  test('with updates off, --check reports a newer build without downloading it', async () => {
    const { rig, handle } = makeRig({ deviceFile: 'updates: {mode: manual}' });
    await settleLaunchCheck();
    offers(rig, '0.3.2');
    expect(await handle.updateFromCli(false)).toEqual({
      current: '0.3.1',
      available: '0.3.2',
      action: 'available',
      channel: 'latest',
    });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  test('with updates off, an explicit update downloads and relaunches without offering the card', async () => {
    const { rig, handle } = makeRig({ deviceFile: 'updates: {mode: manual}' });
    await settleLaunchCheck();
    offers(rig, '0.3.2');
    expect(await handle.updateFromCli(true)).toMatchObject({
      action: 'installing',
      available: '0.3.2',
    });
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    rig.updater.checkForUpdates.mockImplementation(async () => undefined);
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await vi.waitFor(() => expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1));
    expect(downloadedSends(rig.captured)).toEqual([]);
  });

  test('with updates off, an explicit update does not let a later unattended offer download', async () => {
    const { rig, handle } = makeRig({ deviceFile: 'updates: {mode: manual}' });
    await settleLaunchCheck();
    rig.updater.checkForUpdates.mockImplementation(async () => {
      rig.updater.emit('update-not-available', { version: '0.3.1' });
    });
    expect(await handle.updateFromCli(true)).toMatchObject({ action: 'up-to-date' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  test('a downloaded build whose staging could not be saved is still reported, and stages on retry', async () => {
    const { rig, handle } = makeRig();
    await settleLaunchCheck();
    rig.failNextPersist = true;
    rig.updater.emit('update-available', { version: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.failNextPersist = false;
    expect(rig.state.versionPendingInstall).toBeNull();
    rig.updater.downloadUpdate.mockClear();
    offers(rig, '0.3.2');

    expect(await handle.updateFromCli(false)).toEqual({
      current: '0.3.1',
      available: '0.3.2',
      action: 'available',
      channel: 'latest',
    });
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);

    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(await handle.updateFromCli(false)).toEqual({
      current: '0.3.1',
      available: '0.3.2',
      action: 'ready',
      channel: 'latest',
    });
  });

  test('a build that does not update itself says so, naming the running app', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    onTestFinished(() => vi.unstubAllEnvs());
    const { handle } = makeRig({ isPackaged: false });
    expect(await handle.updateFromCli(true)).toMatchObject({
      action: 'failed',
      message:
        'This build of OpenKnowledge Beta does not update itself. Download the latest version from https://github.com/inkeep/openknowledge/releases.',
    });
  });
});

function liveTimersFor(clock: FakeClock, ms: number): number {
  return [...clock.timers.values()].filter((t) => t.ms === ms && t.state === 'live').length;
}

async function settleLaunchCheck(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function downloadedSends(captured: CapturedSend[]): unknown[] {
  return captured.filter((c) => c.channel === 'ok:update:downloaded').map((c) => c.payload);
}

describe('device update setting', () => {
  test('an unreadable file pauses the periodic check through an outage and repair resumes once', async () => {
    const { rig } = makeRig({
      platform: 'win32',
      lastSuccessfulCheckAt: '2026-04-20T00:00:00Z',
      stuckHintShown: true,
    });
    const follow = await followDeviceSettings(rig.device);
    await settleLaunchCheck();
    const [, timer] = liveTimerFor(rig.clock, UPDATE_CHECK_INTERVAL_MS);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.autoInstallOnAppQuit).toBe(true);
    const history = { ...rig.state };
    writeFileSync(rig.device.file, 'updates: [');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('unreadable');
    expect(rig.updater.autoInstallOnAppQuit).toBe(false);
    follow.setConnected(false);
    expect(rig.device.settings.read('updates.mode').contactLost).toBe(true);
    timer.cb();
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(0);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.state).toEqual(history);
    expect(downloadedSends(rig.captured)).toEqual([]);
    writeFileSync(rig.device.file, 'updates:\n  mode: automatic\n');
    follow.setConnected(true);
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('answered');
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(rig.updater.autoInstallOnAppQuit).toBe(true);
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(1);
    writeFileSync(rig.device.file, '{}');
    follow.refresh();
    await expect
      .poll(() => rig.device.settings.read('updates.mode').answeredEntry?.source)
      .toBe('default');
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(1);
    expect(downloadedSends(rig.captured)).toEqual([]);
  });

  test('an unreadable file keeps the staged notice and check history, and repair from Automatic to Manual withdraws and resets them', async () => {
    const { rig, handle } = makeRig({
      platform: 'darwin',
      lastSuccessfulCheckAt: '2026-04-20T00:00:00Z',
      stuckHintShown: true,
      stagedInSession: '0.3.2',
      extraWindowCount: 1,
    });
    const follow = await followDeviceSettings(rig.device);
    const history = { ...rig.state };
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
    expect(handle.installsOnQuit()).toBe(true);
    for (const win of rig.windows) {
      expect(downloadedSends(win)).toEqual([{ version: '0.3.2' }]);
    }
    writeFileSync(rig.device.file, 'updates: [');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('unreadable');
    await plainQuit(handle);
    expect(rig.native.checkForUpdates).not.toHaveBeenCalled();
    expect(handle.installsOnQuit()).toBe(false);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
    expect(rig.state).toEqual(history);
    for (const win of rig.windows) {
      expect(downloadedSends(win)).toEqual([{ version: '0.3.2' }]);
    }
    writeFileSync(rig.device.file, 'updates:\n  mode: manual\n');
    follow.refresh();
    await expect
      .poll(() => rig.device.settings.read('updates.mode').answeredEntry?.value)
      .toBe('manual');
    expect(rig.state).toEqual({ ...history, lastSuccessfulCheckAt: null, stuckHintShown: false });
    for (const win of rig.windows) {
      expect(downloadedSends(win)).toEqual([{ version: '0.3.2' }, { version: null }]);
    }
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  test('a manual check while paused says quit will not install the staged build and Quit and Restart still does', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('relaunch' as const));
    const { rig, handle } = makeRig({
      platform: 'darwin',
      stagedInSession: '0.3.2',
      showCheckNowResult,
    });
    const follow = await followDeviceSettings(rig.device);
    writeFileSync(rig.device.file, 'updates: [');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('unreadable');
    await plainQuit(handle);
    expect(rig.native.checkForUpdates).not.toHaveBeenCalled();
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await settleAsyncWork();
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'ready-to-install',
      currentVersion: '0.3.1',
      stagedVersion: '0.3.2',
      relaunch: 'available',
      installOnQuit: 'paused',
    });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('a manual check while paused does not say updates are paused when Squirrel already holds the build for quit', async () => {
    const showCheckNowResult = vi.fn(() => Promise.resolve('later' as const));
    const nativeUpdateRisk = createNativeUpdateRisk('darwin');
    const { rig } = makeRig({
      platform: 'darwin',
      stagedInSession: '0.3.2',
      showCheckNowResult,
      nativeUpdateRisk,
    });
    nativeUpdateRisk.nativeDownload();
    const follow = await followDeviceSettings(rig.device);
    writeFileSync(rig.device.file, 'updates: [');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('unreadable');
    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await settleAsyncWork();
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'ready-to-install',
      currentVersion: '0.3.1',
      stagedVersion: '0.3.2',
      relaunch: 'available',
    });
  });

  test('repair to Automatic from an unreadable launch offers the build an earlier session staged', async () => {
    const { rig, handle } = makeRig({ deviceFile: 'updates: [', versionPendingInstall: '0.3.2' });
    const follow = await followDeviceSettings(rig.device);
    expect(rig.device.settings.read('updates.mode').state).toBe('unreadable');
    expect(handle.getPendingUpdate()).toBeNull();
    expect(downloadedSends(rig.captured)).toEqual([]);
    writeFileSync(rig.device.file, 'updates:\n  mode: automatic\n');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('answered');
    expect(downloadedSends(rig.captured)).toEqual([{ version: '0.3.2' }]);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('darwin: a relaunch while the file is unreadable keeps the build an earlier session staged and can be retried', async () => {
    const { rig, handle } = makeRig({
      versionPendingInstall: '0.3.2',
      versionPendingInstallStagedAt: COMMITTED_LONG_AGO,
      attemptedInstall: '0.3.2',
      extraWindowCount: 1,
    });
    const follow = await followDeviceSettings(rig.device);
    await settleLaunchCheck();
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
    writeFileSync(rig.device.file, 'updates: [');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('unreadable');
    const history = { ...rig.state };
    expect(history.versionPendingInstall).toBe('0.3.2');
    expect(history.attemptedInstall).toBe('0.3.2');
    for (const win of rig.windows) win.length = 0;

    const paused = await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });

    expect(rig.state).toEqual(history);
    expect(paused).toEqual({ kind: 'relaunch-now', ok: false, reason: 'settings-unreadable' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
    for (const win of rig.windows) {
      expect(
        win.filter((c) => c.channel === 'ok:update:relaunch-failed').map((c) => c.payload),
      ).toEqual([{ version: '0.3.2', reason: 'settings-unreadable' }]);
    }
    await expect(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })).resolves.toEqual(
      paused,
    );
    expect(rig.state).toEqual(history);

    writeFileSync(rig.device.file, 'updates:\n  mode: automatic\n');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('answered');
    rig.updater.checkForUpdates.mockImplementation(() => {
      rig.updater.emit('update-available', { version: '0.3.2' });
      return Promise.resolve(undefined);
    });
    const retried = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    await expect.poll(() => rig.updater.downloadUpdate.mock.calls.length).toBe(1);
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await expect(retried).resolves.toEqual({
      kind: 'relaunch-now',
      ok: true,
      status: 'installing',
    });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  test('repair resumes the periodic check once after the launch reclaim has settled', async () => {
    const reclaim = vi.fn(() => Promise.resolve());
    const { rig } = makeRig({ platform: 'win32', reclaimStagedUpdateCache: reclaim });
    const follow = await followDeviceSettings(rig.device);
    await expect.poll(() => liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(1);
    expect(reclaim).toHaveBeenCalledTimes(1);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    writeFileSync(rig.device.file, 'updates: [');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('unreadable');
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(0);
    writeFileSync(rig.device.file, 'updates:\n  mode: automatic\n');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('answered');
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(1);
  });

  test('an endpoint that omits the update setting grants no automatic download', async () => {
    const { rig } = makeRig({ platform: 'win32' });
    await followDeviceSettings(
      rig.device,
      DEVICE_SETTINGS.filter((entry) => entry.name !== 'updates.mode'),
    );
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('unanswered');
    expect(rig.device.settings.read('updates.mode').value).toBe('automatic');
    expect(rig.updater.autoInstallOnAppQuit).toBe(false);
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  test.each(['automatic', 'manual'] as const)(
    'transport loss keeps the last %s choice in effect',
    async (mode) => {
      const { rig } = makeRig({ platform: 'win32', deviceFile: `updates: {mode: ${mode}}` });
      const follow = await followDeviceSettings(rig.device);
      follow.setConnected(false);
      expect(rig.device.settings.read('updates.mode').state).toBe('last-known');
      rig.updater.emit('update-available', { version: '0.3.2' });
      expect(rig.updater.autoInstallOnAppQuit).toBe(mode === 'automatic');
      expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(mode === 'automatic' ? 1 : 0);
    },
  );

  test('a file failure between a check and its offer prevents the download', async () => {
    const { rig } = makeRig();
    const follow = await followDeviceSettings(rig.device);
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    writeFileSync(rig.device.file, 'updates: [');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('unreadable');
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    writeFileSync(rig.device.file, 'updates: {mode: automatic}');
    follow.refresh();
    await expect.poll(() => rig.device.settings.read('updates.mode').state).toBe('answered');
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  test('an acknowledged check can subsequently report a native error without a window', async () => {
    const check = Promise.withResolvers<undefined>();
    const showCheckNowResult = vi.fn();
    const { rig } = makeRig({
      deviceFile: 'updates: [',
      windowless: true,
      showCheckNowResult,
      updaterSetup: (updater) => updater.checkForUpdates.mockReturnValue(check.promise),
    });
    await expect(rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' })).resolves.toEqual({
      kind: 'check-now',
    });
    expect(showCheckNowResult).not.toHaveBeenCalled();
    check.reject(new Error('connection refused'));
    await expect
      .poll(() => showCheckNowResult.mock.calls)
      .toEqual([[expect.objectContaining({ kind: 'error' })]]);
  });

  test('unreadable settings leave a windowless manual check available without downloading', async () => {
    const showCheckNowResult = vi.fn();
    const { rig } = makeRig({ deviceFile: 'updates: [', windowless: true, showCheckNowResult });
    expect(rig.device.settings.read('updates.mode').state).toBe('unreadable');
    const dispatch = rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    await expect(dispatch).resolves.toEqual({ kind: 'check-now' });
    expect(showCheckNowResult).toHaveBeenCalledWith({
      kind: 'available',
      latestVersion: '0.3.2',
      currentVersion: '0.3.1',
      download: 'paused',
    });
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    test(`${platform}: off at boot issues no check, schedules no timer, and disables install-on-quit`, async () => {
      const { rig } = makeRig({ platform, deviceFile: 'updates: {mode: manual}' });
      await settleLaunchCheck();
      expect(rig.updater.checkForUpdates).not.toHaveBeenCalled();
      expect(rig.clock.setTimeout).not.toHaveBeenCalled();
      expect(rig.updater.autoInstallOnAppQuit).toBe(false);
      expect(rig.dispatches).toContain('skipped-updates-off' as DispatchKind);
      expect(rig.ipc.handlers.has('ok:update:dispatch')).toBe(true);
    });
  }

  test('a readable unusable device mode supplies the registered automatic default', async () => {
    const { rig } = makeRig({ deviceFile: 'updates: {mode: never}', platform: 'win32' });
    const reading = rig.device.settings.read('updates.mode');
    expect(reading.state).toBe('answered');
    expect(reading.answeredEntry).toMatchObject({ source: 'unusable', value: 'automatic' });
    await settleLaunchCheck();
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.autoInstallOnAppQuit).toBe(true);
  });

  test('turning updates off before the deferred launch check runs skips that check', async () => {
    let settleReclaim: () => void = () => {};
    const reclaim = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      settleReclaim = resolve;
      return promise;
    });
    const { rig } = makeRig({ reclaimStagedUpdateCache: reclaim });
    await rig.changeMode('manual');
    settleReclaim();
    await settleLaunchCheck();
    expect(rig.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(0);
    expect(rig.state.lastSuccessfulCheckAt).toBeNull();
    expect(rig.dispatches).toContain('skipped-updates-off' as DispatchKind);
  });

  test('a check that succeeds after the switch to off records no check time', async () => {
    const { rig } = makeRig({ deviceFile: 'updates: {mode: manual}' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    rig.updater.emit('update-not-available', { version: '0.3.1' });
    expect(rig.state.lastSuccessfulCheckAt).toBeNull();
  });

  test('darwin: a build downloaded while off is offered as soon as updates come back on', async () => {
    const { rig, handle } = makeRig({ deviceFile: 'updates: {mode: manual}' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.captured.length = 0;

    await rig.changeMode('automatic');

    expect(rig.dispatches).not.toContain('staged-install-rebind' as DispatchKind);
    expect(downloadedSends(rig.captured)).toEqual([{ version: '0.3.2' }]);
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('win32: a build staged while off is re-staged, then committed and offered, when updates come back on', async () => {
    const { rig } = makeRig({ platform: 'win32', deviceFile: 'updates: {mode: manual}' });
    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.captured.length = 0;

    await rig.changeMode('automatic');
    expect(downloadedSends(rig.captured)).toEqual([]);
    expect(rig.dispatches).toContain('staged-install-rebind' as DispatchKind);

    rig.updater.emit('update-available', { version: '0.3.2' });
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(rig.updater.autoInstallOnAppQuit).toBe(true);
    rig.updater.emit('update-downloaded', { version: '0.3.2' });

    expect(rig.state.attemptedInstall).toBe('0.3.2');
    expect(rig.state.attemptedInstallHandoffAt).toBeNull();
    expect(downloadedSends(rig.captured)).toEqual([{ version: '0.3.2' }]);
  });

  test('win32: a build staged while off is not committed before it is re-staged, so a quit records no handoff', async () => {
    const { rig, handle } = makeRig({ platform: 'win32', deviceFile: 'updates: {mode: manual}' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.changeMode('automatic');

    expect(rig.state.attemptedInstall).toBeNull();
    handle.recordInstallHandoffOnQuit();
    expect(rig.state.attemptedInstallHandoffAt).toBeNull();
  });

  test('a build staged in an earlier session with install-on-quit off is committed when it is re-downloaded with it on', () => {
    const { rig } = makeRig({ platform: 'win32', versionPendingInstall: '0.3.2' });
    expect(rig.state.attemptedInstall).toBeNull();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.attemptedInstall).toBe('0.3.2');
    expect(rig.dispatches).toContain('update-downloaded-install-committed' as DispatchKind);
  });

  test('a re-download of a build whose install was already attempted keeps its retry count', () => {
    const { rig } = makeRig({
      platform: 'win32',
      versionPendingInstall: '0.3.2',
      attemptedInstall: '0.3.2',
      attemptedInstallSurfacedCount: 1,
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
    });
    const before = { ...rig.state };
    expect(before.attemptedInstallSurfacedCount).toBeGreaterThan(0);
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.attemptedInstall).toBe('0.3.2');
    expect(rig.state.attemptedInstallSurfacedCount).toBe(before.attemptedInstallSurfacedCount);
    expect(rig.state.attemptedInstallHandoffAt).toBe(before.attemptedInstallHandoffAt);
  });

  test('a re-download while install-on-quit is off commits nothing', () => {
    const { rig } = makeRig({
      platform: 'win32',
      deviceFile: 'updates: {mode: manual}',
      versionPendingInstall: '0.3.2',
    });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.attemptedInstall).toBeNull();
  });

  test('linux: a re-download of a pending build records no install commitment', () => {
    const { rig } = makeRig({ platform: 'linux', versionPendingInstall: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.attemptedInstall).toBeNull();
  });

  test('a re-download of a given-up pending version does not restart its retry budget', () => {
    const { rig } = makeRig({
      platform: 'win32',
      versionPendingInstall: '0.3.2',
      gaveUpOnVersion: '0.3.2',
    });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.gaveUpOnVersion).toBe('0.3.2');
  });

  test('a build waiting to be re-staged is not offered to a window that loads', async () => {
    const { rig, handle } = makeRig({ platform: 'win32', deviceFile: 'updates: {mode: manual}' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.changeMode('automatic');

    expect(handle.getPendingUpdate()).toBeNull();
    rig.updater.emit('update-not-available', { version: '0.3.1' });
    expect(handle.getPendingUpdate()).toBeNull();

    rig.updater.emit('update-available', { version: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
  });

  test('an explicit relaunch of a build staged while off records the install attempt', async () => {
    const { rig } = makeRig({ deviceFile: 'updates: {mode: manual}' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.state.attemptedInstall).toBe('0.3.2');
    expect(rig.state.attemptedInstallHandoffAt).not.toBeNull();
  });

  test('choosing manual persists, cancels the periodic timer, and retracts the card in every window', async () => {
    const { rig } = makeRig({ extraWindowCount: 2, stuckHintShown: true });
    await settleLaunchCheck();
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(1);
    await rig.changeMode('manual');
    expect(rig.device.settings.read('updates.mode').answeredEntry?.value).toBe('manual');
    expect(rig.state.stuckHintShown).toBe(false);
    expect(rig.state.lastSuccessfulCheckAt).toBeNull();
    expect(rig.updater.autoInstallOnAppQuit).toBe(false);
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(0);
    for (const win of rig.windows) {
      expect(downloadedSends(win)).toEqual([{ version: null }]);
    }
  });

  test('choosing automatic after manual re-arms one timer and checks immediately', async () => {
    const { rig } = makeRig({ deviceFile: 'updates: {mode: manual}', platform: 'win32' });
    await settleLaunchCheck();
    await rig.changeMode('automatic');
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(1);
    expect(rig.updater.autoInstallOnAppQuit).toBe(true);
    await rig.changeMode('manual');
    await rig.changeMode('automatic');
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(1);
    await rig.changeMode('manual');
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(0);
  });

  test('a periodic timer that fires after the switch to off does not check or reschedule', async () => {
    const { rig } = makeRig();
    await settleLaunchCheck();
    const [timer] = [...rig.clock.timers.values()].filter(
      (t) => t.ms === UPDATE_CHECK_INTERVAL_MS && t.state === 'live',
    );
    await rig.changeMode('manual');
    expect(timer).toBeDefined();
    timer?.cb();
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(0);
  });

  test('an unknown dispatch kind answers with a named refusal', async () => {
    const { rig } = makeRig();
    await expect(rig.ipc.invoke('ok:update:dispatch', { kind: 'reboot' })).resolves.toEqual({
      kind: 'unknown',
      ok: false,
      reason: 'unrecognized-kind',
    });
  });

  test('a manual check under off reports the update without downloading it', async () => {
    const results: unknown[] = [];
    const { rig } = makeRig({
      deviceFile: 'updates: {mode: manual}',
      showCheckNowResult: (result) => {
        results.push(result);
        return undefined;
      },
    });
    rig.updater.checkForUpdates = vi.fn(async () => {
      rig.updater.emit('update-available', { version: '0.3.2' });
      return {};
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    await settleLaunchCheck();
    expect(rig.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(rig.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(rig.dispatches).toContain('download-skipped-updates-off' as DispatchKind);
    expect(results).toEqual([
      { kind: 'available', currentVersion: '0.3.1', latestVersion: '0.3.2', download: 'manual' },
    ]);
    expect(liveTimersFor(rig.clock, UPDATE_CHECK_INTERVAL_MS)).toBe(0);
  });

  test('a manual check under auto reports a background download', async () => {
    const results: unknown[] = [];
    const { rig } = makeRig({
      showCheckNowResult: (result) => {
        results.push(result);
        return undefined;
      },
    });
    await settleLaunchCheck();
    rig.updater.checkForUpdates = vi.fn(async () => {
      rig.updater.emit('update-available', { version: '0.3.2' });
      return {};
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    await settleLaunchCheck();
    expect(rig.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      {
        kind: 'available',
        currentVersion: '0.3.1',
        latestVersion: '0.3.2',
        download: 'background',
      },
    ]);
  });

  test('the stuck hint never fires under off', () => {
    const { rig } = makeRig({
      deviceFile: 'updates: {mode: manual}',
      lastSuccessfulCheckAt: '2020-01-01T00:00:00.000Z',
    });
    rig.updater.emit('error', Object.assign(new Error('offline'), { code: 'HTTP_ERROR_500' }));
    expect(rig.captured.filter((c) => c.channel === 'ok:update:stuck-hint')).toHaveLength(0);
    expect(rig.dispatches).toContain('stuck-hint-skipped-updates-off' as DispatchKind);
  });

  test('a download finishing after the switch to off stages quietly without arming an install', () => {
    const { rig, handle } = makeRig({ deviceFile: 'updates: {mode: manual}' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.state.attemptedInstall).toBeNull();
    expect(downloadedSends(rig.captured)).toHaveLength(0);
    expect(handle.getPendingUpdate()).toBeNull();
    expect(rig.dispatches).toContain('update-downloaded-quiet' as DispatchKind);
  });

  test('an explicit relaunch still installs a build staged before the switch to off', async () => {
    const { rig } = makeRig();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.changeMode('manual');
    const checksBeforeRelaunch = rig.updater.checkForUpdates.mock.calls.length;
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(rig.updater.checkForUpdates.mock.calls.length).toBe(checksBeforeRelaunch);
  });

  test('the boot install-failure notice is not surfaced under off', () => {
    const { rig } = makeRig({
      deviceFile: 'updates: {mode: manual}',
      attemptedInstall: '0.3.2',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.dispatches).toContain('install-failed-notice-skipped-updates-off' as DispatchKind);
  });

  test('an unreadable settings file still surfaces the boot install-failure notice it spends', () => {
    const { rig } = makeRig({
      deviceFile: 'updates: [',
      attemptedInstall: '0.3.2',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
      attemptedInstallSurfacedCount: INSTALL_FAILURE_MAX_SURFACES - 1,
    });
    expect(rig.device.settings.read('updates.mode').state).toBe('unreadable');
    expect(rig.state.attemptedInstallSurfacedCount).toBe(INSTALL_FAILURE_MAX_SURFACES);
    expect(
      rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed').map((c) => c.payload),
    ).toEqual([{ version: '0.3.2', downloadUrl: STUCK_HINT_DOWNLOAD_URL }]);
  });

  test('switching back to auto re-offers a build staged while it was on to every window', async () => {
    const { rig } = makeRig({ extraWindowCount: 1 });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.changeMode('manual');
    await rig.changeMode('automatic');
    for (const win of rig.windows) {
      expect(downloadedSends(win)).toEqual([
        { version: '0.3.2' },
        { version: null },
        { version: '0.3.2' },
      ]);
    }
    expect(rig.dispatches).not.toContain('staged-install-rebind' as DispatchKind);
  });
});

describe('ready-to-install card dismissal', () => {
  test('dismissal persists per version and hides the card from later windows', async () => {
    const { rig, handle } = makeRig();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'downloaded-dismiss', version: '0.3.2' });
    expect(rig.state.dismissedUpdateVersion).toBe('0.3.2');
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(handle.getPendingUpdate()).toBeNull();
  });

  test('dismissal in one window retracts the card in every open window', async () => {
    const { rig } = makeRig({ extraWindowCount: 2 });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'downloaded-dismiss', version: '0.3.2' });
    for (const win of rig.windows) {
      expect(downloadedSends(win)).toEqual([{ version: '0.3.2' }, { version: null }]);
    }
  });

  test('a dismissal of a build that is no longer staged leaves the current card up', async () => {
    const { rig } = makeRig({ extraWindowCount: 1 });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'downloaded-dismiss', version: '0.3.2' });
    for (const win of rig.windows) {
      expect(downloadedSends(win)).toEqual([{ version: '0.3.2' }, { version: '0.3.3' }]);
    }
  });

  test('a repeated dismissal of the same version broadcasts nothing further', async () => {
    const { rig } = makeRig({ versionPendingInstall: '0.3.2', dismissedUpdateVersion: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'downloaded-dismiss', version: '0.3.2' });
    expect(downloadedSends(rig.captured)).toHaveLength(0);
  });

  test('dismissal survives a relaunch of the app', () => {
    const { handle } = makeRig({
      versionPendingInstall: '0.3.2',
      dismissedUpdateVersion: '0.3.2',
    });
    expect(handle.getPendingUpdate()).toBeNull();
  });

  test('a newer staged version clears the dismissal and surfaces normally', async () => {
    const { rig, handle } = makeRig();
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'downloaded-dismiss', version: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    expect(rig.state.dismissedUpdateVersion).toBeNull();
    expect(handle.getPendingUpdate()).toEqual({ version: '0.3.3' });
  });

  test('a manual check clears the recorded dismissal and brings the card back', async () => {
    const { rig } = makeRig({ versionPendingInstall: null });
    stageInSession(rig, '0.3.2');
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'downloaded-dismiss', version: '0.3.2' });
    rig.captured.length = 0;

    rig.ipc.invoke('ok:update:dispatch', { kind: 'check-now' });
    expect(rig.state.dismissedUpdateVersion).toBeNull();
    rig.updater.emit('update-available', { version: '0.3.2' });

    expect(downloadedSends(rig.captured)).toEqual([{ version: '0.3.2' }]);
  });
});

describe('install-failure give-up tombstone', () => {
  test('a re-downloaded given-up version stays quiet and does not restart the budget', () => {
    const { rig, handle } = makeRig({ gaveUpOnVersion: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.attemptedInstallSurfacedCount).toBe(0);
    expect(downloadedSends(rig.captured)).toHaveLength(0);
    expect(handle.getPendingUpdate()).toBeNull();
  });

  test('the given-up version stays bounded across boots after an explicit relaunch re-arms it', () => {
    const { rig } = makeRig({
      gaveUpOnVersion: '0.3.2',
      attemptedInstall: '0.3.2',
      attemptedInstallHandoffAt: COMMITTED_LONG_AGO,
    });
    expect(rig.captured.filter((c) => c.channel === 'ok:update:relaunch-failed')).toHaveLength(0);
    expect(rig.state.attemptedInstall).toBeNull();
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
    expect(rig.dispatches).toContain('install-failed-after-giveup' as DispatchKind);
  });

  test('a genuinely newer version clears the tombstone and arms normally', () => {
    const { rig } = makeRig({ gaveUpOnVersion: '0.3.2' });
    rig.updater.emit('update-downloaded', { version: '0.3.3' });
    expect(rig.state.gaveUpOnVersion).toBeNull();
    expect(rig.state.attemptedInstall).toBe('0.3.3');
    expect(downloadedSends(rig.captured)).toEqual([{ version: '0.3.3' }]);
  });

  test('the tombstone clears once the running version reaches it', () => {
    const { rig } = makeRig({ appVersion: '0.3.2', gaveUpOnVersion: '0.3.2' });
    expect(rig.state.gaveUpOnVersion).toBeNull();
    expect(rig.dispatches).toContain('install-giveup-reconciled' as DispatchKind);
  });

  test('an explicit relaunch still installs the given-up version', async () => {
    const { rig } = makeRig({
      gaveUpOnVersion: '0.3.2',
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
    });
    await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
    expect(rig.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe('native staging safety', () => {
  test('macOS: switching updates off before the handoff leaves nothing to install on quit', async () => {
    const { rig, handle } = makeRig({ platform: 'darwin' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(handle.installsOnQuit()).toBe(true);
    await rig.changeMode('manual');
    expect(handle.installsOnQuit()).toBe(false);
  });

  test('macOS: a download callback without a version hands nothing to the installer', () => {
    const { rig, handle } = makeRig({ platform: 'darwin' });
    rig.updater.emit('update-downloaded', {});
    expect(handle.installsOnQuit()).toBe(false);
  });

  test('macOS: a Squirrel download marks the quit as installing even with updates switched off', async () => {
    const nativeUpdateRisk = createNativeUpdateRisk('darwin');
    const { rig, handle } = makeRig({ platform: 'darwin', nativeUpdateRisk });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    nativeUpdateRisk.nativeDownload();
    await rig.changeMode('manual');
    expect(handle.installsOnQuit()).toBe(true);
  });

  test('Windows: a download whose staging could not be saved still counts as installing on quit', () => {
    const { rig, handle } = makeRig({ platform: 'win32' });
    rig.failNextPersist = true;
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    rig.failNextPersist = false;
    expect(rig.state.versionPendingInstall).toBeNull();
    expect(rig.updater.autoInstallOnAppQuit).toBe(true);
    expect(handle.installsOnQuit()).toBe(true);
  });

  test('a download completed with automatic installation disabled does not invent native staging', () => {
    const { rig, handle } = makeRig({ platform: 'darwin', deviceFile: 'updates: {mode: manual}' });
    rig.updater.emit('update-downloaded', { version: '0.3.2' });
    expect(handle.installsOnQuit()).toBe(false);
  });

  test('an installer refusal invalidates preparation so Cloud sync can resume', async () => {
    const cancelInstallPreparation = vi.fn();
    const { rig } = makeRig({
      versionPendingInstall: '0.3.2',
      stagedInSession: '0.3.2',
      prepareForInstall: async () => undefined,
      cancelInstallPreparation,
    });
    rig.updater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('synthetic handoff refusal');
    });
    await expect(rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' })).rejects.toThrow(
      'synthetic handoff refusal',
    );
    expect(cancelInstallPreparation).toHaveBeenCalledOnce();
    expect(rig.state.versionPendingInstall).toBe('0.3.2');
  });
});

test('Stay during relaunch teardown invalidates the old install and a fresh request prepares again', async () => {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let preparationCount = 0;
  const restore = vi.fn();
  const gate = createUpdatePreparation({
    selected: () => true,
    postponeQuit: () => false,
    unexpectedFailure() {},
    prepare: async () => {
      preparationCount++;
      return undefined;
    },
    restore,
    blocked: vi.fn(),
    defer: () => {},
    quit: () => {},
  });
  const { rig } = makeRig({
    versionPendingInstall: '0.3.2',
    stagedInSession: '0.3.2',
    prepareForInstall: () => gate.prepare(),
    captureInstallPreparation: () => gate.capture(),
    cancelInstallPreparation: () => gate.cancel(),
    prepareForRelaunch: async () => {
      entered.resolve();
      await released.promise;
    },
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      id: 7,
      navigationHistory: { getActiveIndex: () => 0, goToIndex: () => {} },
      reload() {},
      reloadIgnoringCache() {},
    }),
    close() {},
  });
  let beforeQuit: () => void = () => {};
  const closeGuard = installCloudCloseGuard({
    onWindowCreated: (cb) => cb(window),
    onBeforeQuit: (cb) => {
      beforeQuit = cb;
    },
    canAsk: () => true,
    signal: () => {},
    quit: () => {},
    defer: () => {},
    onQuitCancelled: () => gate.cancel(),
  });
  const installing = rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
  await entered.promise;
  expect(gate.beforeQuit({ preventDefault: vi.fn() })).toBe(false);
  beforeQuit();
  window.emit('close');
  window.webContents.emit('will-prevent-unload', { preventDefault() {} });
  expect(closeGuard.decide(7, 'stay')).toEqual({ ok: true });
  expect(restore).toHaveBeenCalledOnce();
  released.resolve();
  await expect(installing).resolves.toEqual({
    kind: 'relaunch-now',
    ok: false,
    reason: 'cloud-drain-incomplete',
  });
  expect(rig.updater.quitAndInstall).not.toHaveBeenCalled();
  expect(rig.state.versionPendingInstall).toBe('0.3.2');
  expect(rig.state.attemptedInstallHandoffAt).toBeNull();
  await rig.ipc.invoke('ok:update:dispatch', { kind: 'relaunch-now' });
  expect(preparationCount).toBe(2);
  expect(rig.updater.quitAndInstall).toHaveBeenCalledOnce();
});
