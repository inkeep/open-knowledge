import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ProcessTerminationLookup, ProcessTerminationQuery } from '@inkeep/openknowledge';
import type { OkBugReportCrashDetectedEvent } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { installWasInFlightDuring } from './auto-updater.ts';
import {
  type CrashDetection,
  type CrashDetectionDeps,
  createCrashDetection,
  GPU_CRASH_INVITE_THRESHOLD,
  GPU_CRASH_WINDOW_MS,
  HANDOFF_TEARDOWN_WINDOW_MS,
  INVITE_EXPIRE_AFTER_MS,
  type InstalledAppChange,
  type InstallInFlight,
  MAX_DECLINED_DEATHS,
  type MainExitRecord,
  parseMainExitRecord,
  REINSTALL_KILL_WINDOW_MS,
  readInstalledAppChangeSync,
  SENTINEL_HEARTBEAT_INTERVAL_MS,
  STALE_CRASH_AFTER_MS,
  startLocalCrashReporter,
} from './crash-detection.ts';
import type { StallRead, StallSnapshot, WatchdogRead } from './main-thread-watchdog.ts';
import { buildMinidump } from './minidump.test-helper.ts';
import { type AppState, emptyState } from './state-store.ts';

const fullDisk = vi.hoisted(() => ({ paths: new Set<string>() }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const [target] = args;
      if (typeof target === 'string' && fullDisk.paths.has(target)) {
        throw Object.assign(new Error(`ENOSPC: no space left on device, open '${target}'`), {
          code: 'ENOSPC',
        });
      }
      actual.writeFileSync(...args);
    },
  };
});

const tmpDirs: string[] = [];

afterEach(() => {
  fullDisk.paths.clear();
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const FOREIGN_DUMP = buildMinidump([
  '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  '/usr/lib/dyld',
]);

const UNPARSEABLE_DUMP = Buffer.from('minidump-bytes-that-are-not-a-minidump');

const CRASHED_VERSION = '0.41.0';
const DETECTING_VERSION = '0.46.1';
const BLIP_VERSION = '0.44.2';

interface Rig {
  deps: CrashDetectionDeps;
  emitted: OkBugReportCrashDetectedEvent[];
  warnings: Record<string, unknown>[];
  errors: Record<string, unknown>[];
  infos: Record<string, unknown>[];
  ownDump: Buffer;
  ownDumpStamped(version: string): Buffer;
  ownDumpWithAxMode(version: string, mode: string): Buffer;
  ownDumpWithProcessType(processType: string, version?: string): Buffer;
  ownDumpSimulated: Buffer;
  ownDumpCrashed: Buffer;
  ownSizedForeignDump: Buffer;
  setRendererAvailable(available: boolean): void;
  setBootSessionUuid(uuid: string | null): void;
  setBootStartedAtMs(ms: number | null): void;
  setInstallInFlight(inFlight: InstallInFlight | null): void;
  setProcessTermination(lookup: ProcessTerminationLookup): void;
  processTerminationQueries: ProcessTerminationQuery[];
  setInstalledAppChange(change: InstalledAppChange): void;
  setInstalledAppChangedAtMs(ms: number): void;
  installedAppQueries(): number;
  setAppVersion(version: string): void;
  setWatchdogRead(read: WatchdogRead): void;
  setStallRead(read: StallRead): void;
  watchdogStarts: string[];
  watchdogStops(): number;
  tick(): Date;
  advance(ms: number): void;
  nowMs(): number;
  dir: string;
}

function makeRig(): Rig {
  const dir = mkdtempSync(resolve(tmpdir(), 'ok-crash-detection-'));
  tmpDirs.push(dir);
  const emitted: OkBugReportCrashDetectedEvent[] = [];
  const warnings: Record<string, unknown>[] = [];
  const errors: Record<string, unknown>[] = [];
  const infos: Record<string, unknown>[] = [];
  let rendererAvailable = true;
  let bootSessionUuid: string | null = 'boot-epoch-a';
  let bootStartedAtMs: number | null = null;
  let installInFlight: InstallInFlight | null = null;
  let processTermination: ProcessTerminationLookup = {
    outcome: 'not-killed',
    reportsRead: 0,
    unreadable: 0,
    unparseable: 0,
    skippedNewerOverCap: 0,
  };
  const processTerminationQueries: ProcessTerminationQuery[] = [];
  let installedAppChange: InstalledAppChange = { kind: 'unreadable', error: 'ENOENT' };
  let installedAppQueries = 0;
  let watchdogRead: WatchdogRead = { kind: 'absent' };
  let stallRead: StallRead = { kind: 'absent' };
  const watchdogStarts: string[] = [];
  let watchdogStops = 0;
  let clockMs = Date.parse('2026-07-10T00:00:00.000Z');
  const appBundleRoot = join(dir, 'Applications', 'OpenKnowledge.app');
  const ownModules = [
    join(
      appBundleRoot,
      'Contents',
      'Frameworks',
      'OpenKnowledge Helper (Renderer).app',
      'Contents',
      'MacOS',
      'OpenKnowledge Helper (Renderer)',
    ),
    '/usr/lib/dyld',
  ];
  const rig: Rig = {
    dir,
    emitted,
    warnings,
    errors,
    infos,
    ownDump: buildMinidump(ownModules),
    ownDumpSimulated: buildMinidump(ownModules, { exceptionCode: 0x4350_7378 }),
    ownDumpCrashed: buildMinidump(ownModules, { exceptionCode: 0xc000_0005 }),
    ownSizedForeignDump: buildMinidump(
      ownModules.map((modulePath) =>
        modulePath.replace(appBundleRoot, join(dir, 'Applicationz', 'OpenKnowledge.app')),
      ),
    ),
    ownDumpStamped: (version: string) =>
      buildMinidump(ownModules, {
        annotations: { _productName: 'OpenKnowledge', _version: version, prod: 'Electron' },
      }),
    ownDumpWithAxMode: (version: string, mode: string) =>
      buildMinidump(ownModules, {
        annotations: { _productName: 'OpenKnowledge', _version: version, prod: 'Electron' },
        annotationObjects: [{}, { ax_mode: mode, process_type: 'renderer' }],
      }),
    ownDumpWithProcessType: (processType: string, version = CRASHED_VERSION) =>
      buildMinidump(ownModules, {
        annotations: { _productName: 'OpenKnowledge', _version: version, prod: 'Electron' },
        annotationObjects: [{}, { process_type: processType }],
      }),
    setRendererAvailable(available: boolean) {
      rendererAvailable = available;
    },
    setBootSessionUuid(uuid: string | null) {
      bootSessionUuid = uuid;
    },
    setBootStartedAtMs(ms: number | null) {
      bootStartedAtMs = ms;
    },
    setInstallInFlight(inFlight: InstallInFlight | null) {
      installInFlight = inFlight;
    },
    setProcessTermination(lookup: ProcessTerminationLookup) {
      processTermination = lookup;
    },
    processTerminationQueries,
    setInstalledAppChange(change: InstalledAppChange) {
      installedAppChange = change;
    },
    setInstalledAppChangedAtMs(ms: number) {
      installedAppChange = { kind: 'read', changedAtMs: ms };
    },
    installedAppQueries: () => installedAppQueries,
    setAppVersion(version: string) {
      rig.deps.appVersion = version;
    },
    setWatchdogRead(read: WatchdogRead) {
      watchdogRead = read;
    },
    setStallRead(read: StallRead) {
      stallRead = read;
    },
    watchdogStarts,
    watchdogStops: () => watchdogStops,
    tick() {
      clockMs += 10_000;
      return new Date(clockMs);
    },
    advance(ms: number) {
      clockMs += ms;
    },
    nowMs() {
      return clockMs;
    },
    deps: {
      sentinelPath: join(dir, 'user-data', 'bug-report-dirty-shutdown.json'),
      mainExitPath: join(dir, 'user-data', 'bug-report-main-exit.json'),
      ackStorePath: join(dir, 'user-data', 'bug-report-crash-acks.json'),
      crashDumpsDir: join(dir, 'crash-dumps'),
      appBundleRoot,
      appVersion: CRASHED_VERSION,
      processId: 20480,
      platform: 'darwin',
      emit(event) {
        if (!rendererAvailable) return false;
        emitted.push(event);
        return true;
      },
      now: () => {
        clockMs += 10_000;
        return new Date(clockMs);
      },
      currentBootSessionUuid: () => bootSessionUuid,
      currentBootStartedAtMs: () => bootStartedAtMs,
      installInFlight: () => installInFlight,
      processTermination: (query) => {
        processTerminationQueries.push(query);
        return processTermination;
      },
      installedAppChange: () => {
        installedAppQueries += 1;
        return installedAppChange;
      },
      mainThreadWatchdog: {
        readPrevious: () => watchdogRead,
        readPreviousStall: () => stallRead,
        start: (bootId: string) => {
          watchdogStarts.push(bootId);
          watchdogRead = { kind: 'absent' };
          stallRead = { kind: 'absent' };
          return {
            stop: () => {
              watchdogStops += 1;
            },
          };
        },
      },
      logger: {
        info: (payload) => {
          infos.push(payload);
        },
        warn: (payload) => {
          warnings.push(payload);
        },
        error: (payload) => {
          errors.push(payload);
        },
      },
    },
  };
  return rig;
}

function bootInvite(armed: OkBugReportCrashDetectedEvent | null) {
  expect(armed?.kind).toBe('boot');
  if (armed?.kind !== 'boot') throw new Error('expected a boot invitation, got none');
  return armed;
}

function readSentinel(rig: Rig): Record<string, string | undefined> {
  return JSON.parse(readFileSync(rig.deps.sentinelPath, 'utf8')) as Record<
    string,
    string | undefined
  >;
}

function seedMinidump(rig: Rig, relPath: string, at: Date, contents: Buffer = rig.ownDump): string {
  const dumpPath = join(rig.deps.crashDumpsDir, relPath);
  mkdirSync(dirname(dumpPath), { recursive: true });
  writeFileSync(dumpPath, contents);
  utimesSync(dumpPath, at, at);
  return dumpPath;
}

describe('runtime process-gone invitations', () => {
  test('abnormal renderer death arms one report invitation', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleRenderProcessGone({ reason: 'crashed', exitCode: 5 });

    expect(rig.emitted).toHaveLength(1);
    const event = rig.emitted[0];
    expect(event?.kind).toBe('render-process-gone');
    expect(event?.eventId).toBeTruthy();
    if (event?.kind === 'render-process-gone') {
      expect(event.context.reason).toBe('crashed');
      expect(event.context.exitCode).toBe(5);
    }
    expect(event?.minidumpAvailable).toBe(false);
  });

  test('a renderer crash with a fresh minidump on disk reports it as available', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'completed/renderer.dmp', rig.tick());

    detection.handleRenderProcessGone({ reason: 'crashed' });

    expect(rig.emitted[0]?.minidumpAvailable).toBe(true);
  });

  test('routine process teardown never invites', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    for (const reason of ['clean-exit', 'killed', 'abnormal-exit']) {
      detection.handleRenderProcessGone({ reason });
      detection.handleChildProcessGone({ type: 'Utility', reason });
    }

    expect(rig.emitted).toHaveLength(0);
  });

  test('abnormal child-process death invites with the child identity', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'Utility', reason: 'oom', exitCode: 1 });

    expect(rig.emitted).toHaveLength(1);
    const event = rig.emitted[0];
    expect(event?.kind).toBe('child-process-gone');
    if (event?.kind === 'child-process-gone') {
      expect(event.context.processType).toBe('Utility');
      expect(event.context.reason).toBe('oom');
    }
  });

  test('runtime crash breadcrumbs retain the pre-crash and live process snapshots', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    const processSnapshot = {
      affectedRenderer: { contentsId: 17, rendererPid: 222 },
      lastSampleAgeMs: 4_000,
      lastSample: {
        capturedAt: '2026-09-22T19:25:47.000Z',
        processCount: 0,
        processesTruncated: 0,
        processes: [],
        windowCount: 0,
        windowsTruncated: 0,
        windows: [],
      },
      liveSample: {
        capturedAt: '2026-09-22T19:25:51.000Z',
        processCount: 0,
        processesTruncated: 0,
        processes: [],
        windowCount: 0,
        windowsTruncated: 0,
        windows: [],
      },
    };

    detection.handleRenderProcessGone({
      reason: 'crashed',
      exitCode: -1,
      processSnapshot,
    });
    const first = rig.emitted[0];
    if (!first) throw new Error('expected a report invitation');
    detection.ack(first.eventId);
    detection.handleChildProcessGone({
      type: 'Utility',
      reason: 'crashed',
      exitCode: -1,
      name: 'OpenKnowledge Terminal Host 7',
      serviceName: 'node.mojom.NodeService',
      processSnapshot,
    });

    expect(
      rig.warnings.find((line) => line.event === 'crash-detection.render-process-gone'),
    ).toMatchObject({ processSnapshot });
    expect(
      rig.warnings.find((line) => line.event === 'crash-detection.child-process-gone'),
    ).toMatchObject({
      name: 'OpenKnowledge Terminal Host 7',
      processSnapshot,
    });
    expect(
      rig.warnings.find((line) => line.event === 'crash-detection.child-process-gone'),
    ).not.toHaveProperty('serviceName');
    expect(rig.emitted[0]).not.toHaveProperty('processSnapshot');
    expect(rig.emitted[1]).not.toHaveProperty('processSnapshot');
  });

  test('a second crash stays silent while one invitation is unanswered, and invites again after ack', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleRenderProcessGone({ reason: 'crashed' });
    detection.handleRenderProcessGone({ reason: 'crashed' });
    expect(rig.emitted).toHaveLength(1);

    const first = rig.emitted[0];
    if (!first) throw new Error('expected a first invitation');
    detection.ack(first.eventId);

    detection.handleRenderProcessGone({ reason: 'oom' });
    expect(rig.emitted).toHaveLength(2);
    expect(rig.emitted[1]?.eventId).not.toBe(first.eventId);
  });

  test('with no live renderer the invitation waits and delivers exactly once on renderer-ready', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    rig.setRendererAvailable(false);
    detection.handleRenderProcessGone({ reason: 'crashed' });
    expect(rig.emitted).toHaveLength(0);

    rig.setRendererAvailable(true);
    detection.notifyRendererReady();
    expect(rig.emitted).toHaveLength(1);

    detection.notifyRendererReady();
    expect(rig.emitted).toHaveLength(1);
  });

  test('a crash an hour after an unanswered invitation supersedes it instead of staying silent', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleRenderProcessGone({ reason: 'crashed' });
    expect(rig.emitted).toHaveLength(1);
    const first = rig.emitted[0];
    if (!first) throw new Error('expected a first invitation');

    rig.advance(60 * 60_000);
    detection.handleRenderProcessGone({ reason: 'crashed' });

    expect(rig.emitted).toHaveLength(2);
    expect(rig.emitted[1]?.eventId).not.toBe(first.eventId);
  });

  test('a crash inside the relatedness window still dedupes against the pending invitation', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleRenderProcessGone({ reason: 'crashed' });
    rig.advance(30_000);
    detection.handleRenderProcessGone({ reason: 'crashed' });

    expect(rig.emitted).toHaveLength(1);
  });

  test('a superseded invitation is logged so the silence is legible after the fact', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleRenderProcessGone({ reason: 'crashed' });
    const first = rig.emitted[0];
    if (!first) throw new Error('expected a first invitation');
    rig.advance(60 * 60_000);
    detection.handleRenderProcessGone({ reason: 'crashed' });

    const superseded = rig.warnings.find((w) => w.event === 'crash-detection.superseded');
    expect(superseded).toBeDefined();
    expect(superseded?.supersededEventId).toBe(first.eventId);
  });
});

describe('recoverable GPU crashes', () => {
  function childGoneLog(rig: Rig): Record<string, unknown> | undefined {
    return rig.warnings.find((w) => w.event === 'crash-detection.child-process-gone');
  }

  test('an isolated GPU death never reaches the user', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 5 });

    expect(rig.emitted).toHaveLength(0);
  });

  test('a suppressed GPU death still leaves a breadcrumb naming why', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 5 });

    expect(childGoneLog(rig)).toMatchObject({
      processType: 'GPU',
      reason: 'crashed',
      exitCode: 5,
      gpuCrashesInWindow: 1,
      invitationSuppressed: 'gpu-recoverable',
    });
  });

  test('a GPU that will not stay up invites once the deaths repeat in the window', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    expect(rig.emitted).toHaveLength(0);

    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });

    expect(rig.emitted).toHaveLength(1);
    const event = rig.emitted[0];
    expect(event?.kind).toBe('child-process-gone');
    if (event?.kind === 'child-process-gone') {
      expect(event.context.processType).toBe('GPU');
    }
    const invited = rig.warnings
      .filter((w) => w.event === 'crash-detection.child-process-gone')
      .at(-1);
    expect(invited).toMatchObject({ gpuCrashesInWindow: 3 });
    expect(invited).not.toHaveProperty('invitationSuppressed');
  });

  test('deaths spread beyond the window are independent blips, not a pattern', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    rig.advance(6 * 60_000);
    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });

    expect(rig.emitted).toHaveLength(0);
  });

  test('the reason does not change the carve-out — an oom GPU recovers the same way', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'GPU', reason: 'oom' });

    expect(rig.emitted).toHaveLength(0);
  });

  test('routine GPU teardown does not count toward the window', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'GPU', reason: 'clean-exit' });
    detection.handleChildProcessGone({ type: 'GPU', reason: 'killed' });
    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });

    expect(rig.emitted).toHaveLength(0);
  });

  test('each GPU crash death logs the GPU mode read at that death', () => {
    const rig = makeRig();
    const statuses = [
      { gpu_compositing: 'enabled', rasterization: 'enabled' },
      { gpu_compositing: 'disabled_software', rasterization: 'disabled_software' },
    ];
    let reads = 0;
    const detection = createCrashDetection({
      ...rig.deps,
      gpuFeatureStatus: () => statuses[Math.min(reads++, statuses.length - 1)] ?? {},
    });

    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    detection.handleChildProcessGone({ type: 'GPU', reason: 'clean-exit' });

    const gpuDeaths = rig.warnings.filter((w) => w.event === 'crash-detection.child-process-gone');
    expect(gpuDeaths.map((w) => w.gpuFeatureStatus)).toEqual(statuses);
    expect(reads).toBe(2);
  });

  test('a non-GPU death does not read the GPU mode', () => {
    const rig = makeRig();
    let reads = 0;
    const detection = createCrashDetection({
      ...rig.deps,
      gpuFeatureStatus: () => {
        reads += 1;
        return { gpu_compositing: 'enabled' };
      },
    });

    detection.handleChildProcessGone({ type: 'Utility', reason: 'crashed' });

    expect(reads).toBe(0);
    expect(childGoneLog(rig)).not.toHaveProperty('gpuFeatureStatus');
  });

  test('every other child process still invites on its first death', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'Utility', reason: 'crashed' });

    expect(rig.emitted).toHaveLength(1);
    expect(childGoneLog(rig)).not.toHaveProperty('gpuCrashesInWindow');
  });

  test('a renderer crash still invites while GPU deaths are being held back', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    detection.handleRenderProcessGone({ reason: 'crashed' });

    expect(rig.emitted).toHaveLength(1);
    expect(rig.emitted[0]?.kind).toBe('render-process-gone');
  });
});

describe('boot-time detection', () => {
  test('a dirty shutdown invites once at the next boot, delivered on renderer-ready', () => {
    const rig = makeRig();

    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    const sessionB = createCrashDetection(rig.deps);
    const armed = sessionB.detectBootCrash();
    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(true);
      expect(armed.context.newMinidumps).toBe(0);
      expect(armed.minidumpAvailable).toBe(false);
    }

    expect(rig.emitted).toHaveLength(0);
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(1);
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(1);
  });

  test('a clean quit clears the sentinel and the next boot stays silent', () => {
    const rig = makeRig();

    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    expect(existsSync(rig.deps.sentinelPath)).toBe(true);
    sessionA.markCleanQuit();
    expect(existsSync(rig.deps.sentinelPath)).toBe(false);

    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
  });

  test('an acknowledged boot event never re-prompts, but a later crash prompts as a new event', () => {
    const rig = makeRig();

    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();

    const sessionB = createCrashDetection(rig.deps);
    const first = sessionB.detectBootCrash();
    if (!first) throw new Error('expected a boot invitation after the dirty shutdown');
    sessionB.ack(first.eventId);
    expect(readFileSync(rig.deps.ackStorePath, 'utf8')).toContain(first.eventId);
    sessionB.markCleanQuit();

    const sessionC = createCrashDetection(rig.deps);
    expect(sessionC.detectBootCrash()).toBeNull();

    const sessionD = createCrashDetection(rig.deps);
    const second = sessionD.detectBootCrash();
    expect(second?.kind).toBe('boot');
    expect(second?.eventId).not.toBe(first.eventId);
  });

  test('minidumps predating the store never invite; a fresh one does, and ack retires it', () => {
    const rig = makeRig();
    seedMinidump(rig, 'pending/ancient.dmp', new Date('2026-07-09T00:00:00.000Z'));

    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();
    sessionA.markCleanQuit();

    seedMinidump(rig, 'pending/fresh.dmp', rig.tick());
    const sessionB = createCrashDetection(rig.deps);
    const armed = sessionB.detectBootCrash();
    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(false);
      expect(armed.context.newMinidumps).toBe(1);
      expect(armed.minidumpAvailable).toBe(true);
    }
    if (!armed) throw new Error('expected a minidump-driven boot invitation');
    sessionB.ack(armed.eventId);
    sessionB.markCleanQuit();

    const sessionC = createCrashDetection(rig.deps);
    expect(sessionC.detectBootCrash()).toBeNull();
  });

  test('a corrupt acknowledgment store fails open to a fresh baseline', () => {
    const rig = makeRig();
    mkdirSync(dirname(rig.deps.ackStorePath), { recursive: true });
    writeFileSync(rig.deps.ackStorePath, 'not json{');
    seedMinidump(rig, 'pending/old.dmp', new Date('2026-07-09T00:00:00.000Z'));

    const detection = createCrashDetection(rig.deps);
    expect(detection.detectBootCrash()).toBeNull();

    const rewritten: unknown = JSON.parse(readFileSync(rig.deps.ackStorePath, 'utf8'));
    expect((rewritten as { ackedEventIds: string[] }).ackedEventIds).toEqual([]);
  });

  test('an unreadable sentinel still counts as a dirty shutdown', () => {
    const rig = makeRig();
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(rig.deps.sentinelPath, 'torn-write-not-json');

    const detection = createCrashDetection(rig.deps);
    const armed = detection.detectBootCrash();
    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(true);
    }
  });
});

describe('machine-level death suppression', () => {
  test('a dirty shutdown from the same kernel session still prompts', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(true);
    }
  });

  test('a dirty shutdown across a kernel reboot never prompts', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    rig.setBootSessionUuid('boot-epoch-b');
    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);

    expect(readSentinel(rig).bootSessionUuid).toBe('boot-epoch-b');
  });

  test('suppression logs a breadcrumb naming the reboot', () => {
    const rig = makeRig();
    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    createCrashDetection(rig.deps).detectBootCrash();

    rig.setBootSessionUuid('boot-epoch-b');
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb?.reason).toBe('system-reboot');
    expect(breadcrumb?.prevBootSessionUuid).toBe('boot-epoch-a');
    expect(breadcrumb?.currentBootSessionUuid).toBe('boot-epoch-b');
    expect(breadcrumb?.lastAliveAt).toBeTruthy();
  });

  test('a fresh minidump still prompts across a reboot, as the dump-driven variant', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    seedMinidump(rig, 'pending/native-crash.dmp', rig.tick());

    rig.setBootSessionUuid('boot-epoch-b');
    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(armed?.kind).toBe('boot');
    expect(armed?.eventId.slice(0, 'boot:dump:'.length)).toBe('boot:dump:');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(false);
      expect(armed.context.newMinidumps).toBe(1);
      expect(armed.minidumpAvailable).toBe(true);
    }
  });

  test('a session that died asleep (suspended, never resumed) never prompts', () => {
    const rig = makeRig();
    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteSuspend();

    const sessionB = createCrashDetection(rig.deps);
    const armed = sessionB.detectBootCrash();
    expect(armed).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);

    const breadcrumb = infoLines.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb?.reason).toBe('suspended');
    expect(breadcrumb?.suspendedAt).toBeTruthy();
  });

  test('a session that resumed from suspend before a later, unrelated crash still prompts', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteSuspend();
    sessionA.noteResume();

    const sessionB = createCrashDetection(rig.deps);
    const armed = sessionB.detectBootCrash();
    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(true);
    }
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(1);
  });

  test('an OS shutdown that outran the quit sequence never prompts', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteOsShutdown();

    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
  });

  test('an OS-shutdown suppression logs a warn breadcrumb naming the marker', () => {
    const rig = makeRig();
    const warnLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: () => {},
      warn: (payload: Record<string, unknown>) => {
        warnLines.push(payload);
      },
    };
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteOsShutdown();

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = warnLines.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb?.reason).toBe('os-shutdown');
    expect(breadcrumb?.pendingOsShutdownAt).toBeTruthy();
    expect(breadcrumb?.prevBootSessionUuid).toBe('boot-epoch-a');
  });

  test('the reasons Windows gives reach the suppression breadcrumb', () => {
    const rig = makeRig();
    const warnLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: () => {},
      warn: (payload: Record<string, unknown>) => {
        warnLines.push(payload);
      },
    };
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteOsShutdown(['shutdown', 'logoff']);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = warnLines.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb?.reason).toBe('os-shutdown');
    expect(breadcrumb?.osShutdownReasons).toEqual(['shutdown', 'logoff']);
  });

  test('an OS shutdown that named no cause reads as null, not an empty list', () => {
    const rig = makeRig();
    const warnLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: () => {},
      warn: (payload: Record<string, unknown>) => {
        warnLines.push(payload);
      },
    };
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteOsShutdown();
    expect(readSentinel(rig).osShutdownReasons).toBeUndefined();

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = warnLines.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb?.reason).toBe('os-shutdown');
    expect(breadcrumb?.osShutdownReasons).toBeNull();
  });

  test('a non-array from the native boundary still records the marker', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();

    expect(() => sessionA.noteOsShutdown(null as unknown as readonly string[])).not.toThrow();

    expect(readSentinel(rig).pendingOsShutdownAt).toBeTruthy();
    expect(readSentinel(rig).osShutdownReasons).toBeUndefined();

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(armed).toBeNull();
  });

  test('junk elements are filtered on the way IN, not just on the way out', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();

    sessionA.noteOsShutdown(['shutdown', '', 42, 'logoff'] as unknown as readonly string[]);

    expect((readSentinel(rig) as Record<string, unknown>).osShutdownReasons).toEqual([
      'shutdown',
      'logoff',
    ]);
  });

  test('a malformed reasons array degrades to null rather than throwing', () => {
    const rig = makeRig();
    const warnLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: () => {},
      warn: (payload: Record<string, unknown>) => {
        warnLines.push(payload);
      },
    };
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteOsShutdown(['shutdown']);
    const sentinel = readSentinel(rig) as Record<string, unknown>;
    sentinel.osShutdownReasons = [42, '', null];
    writeFileSync(rig.deps.sentinelPath, JSON.stringify(sentinel));

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = warnLines.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb?.reason).toBe('os-shutdown');
    expect(breadcrumb?.osShutdownReasons).toBeNull();
  });

  test('a cancelled OS shutdown clears the reasons along with the marker', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteOsShutdown(['shutdown']);
    expect((readSentinel(rig) as Record<string, unknown>).osShutdownReasons).toEqual(['shutdown']);

    for (let i = 0; i < 15; i++) sessionA.noteAlive();

    expect(readSentinel(rig).pendingOsShutdownAt).toBeUndefined();
    expect(readSentinel(rig).osShutdownReasons).toBeUndefined();
  });

  test('a cancelled OS shutdown stops suppressing once heartbeats outlive the marker', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteOsShutdown();
    for (let i = 0; i < 15; i++) sessionA.noteAlive();
    expect(readSentinel(rig).pendingOsShutdownAt).toBeUndefined();

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(armed?.kind).toBe('boot');
  });

  test('a pre-upgrade sentinel without a kernel identity prompts as before', () => {
    const rig = makeRig();
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      `${JSON.stringify({ bootId: '1784494925550', startedAt: '2026-07-09T21:02:05.550Z' })}\n`,
    );

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(armed?.kind).toBe('boot');
    expect(armed?.eventId).toBe('boot:1784494925550');
  });

  test('no kernel identity available fails open to prompting', () => {
    const rig = makeRig();
    rig.setBootSessionUuid(null);
    createCrashDetection(rig.deps).detectBootCrash();
    rig.setBootSessionUuid('boot-epoch-b');
    expect(createCrashDetection(rig.deps).detectBootCrash()?.kind).toBe('boot');

    const rig2 = makeRig();
    createCrashDetection(rig2.deps).detectBootCrash();
    rig2.setBootSessionUuid(null);
    expect(createCrashDetection(rig2.deps).detectBootCrash()?.kind).toBe('boot');
  });

  test('the heartbeat refreshes liveness and freezes after a clean quit', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();
    const first = readSentinel(rig).lastAliveAt;
    if (first === undefined) throw new Error('expected lastAliveAt in the sentinel');

    detection.noteAlive();
    const second = readSentinel(rig).lastAliveAt;
    if (second === undefined) throw new Error('expected lastAliveAt after a heartbeat');
    expect(Date.parse(second)).toBeGreaterThan(Date.parse(first));

    detection.markCleanQuit();
    expect(existsSync(rig.deps.sentinelPath)).toBe(false);
    detection.noteAlive();
    expect(existsSync(rig.deps.sentinelPath)).toBe(false);
  });

  test('suspend and resume are mirrored into the sentinel', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();

    detection.noteSuspend();
    expect(readSentinel(rig).suspendedAt).toBeTruthy();

    detection.noteResume();
    expect(readSentinel(rig).suspendedAt).toBeUndefined();
  });
});

describe('newest un-acked minidump lookup', () => {
  test('returns the newest dump past the ack baseline, and none once acked', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    const older = rig.tick();
    const newer = rig.tick();
    seedMinidump(rig, 'pending/older.dmp', older);
    seedMinidump(rig, 'completed/newer.dmp', newer);

    expect(detection.newestMinidumpForReport().path).toBe(
      join(rig.deps.crashDumpsDir, 'completed', 'newer.dmp'),
    );

    detection.ack('boot:some-earlier-event');
    expect(detection.newestMinidumpForReport().path).toBeNull();
  });

  test('dumps already covered by the fresh-install baseline never surface', () => {
    const rig = makeRig();
    seedMinidump(rig, 'pending/historic.dmp', new Date(Date.parse('2026-07-09T00:00:00.000Z')));
    const detection = createCrashDetection(rig.deps);

    expect(detection.newestMinidumpForReport().path).toBeNull();
  });

  test('a crash-dumps dir Crashpad has not created yet reads as no dump', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);

    expect(detection.newestMinidumpForReport().path).toBeNull();
  });
});

describe('crash-dump ownership filtering', () => {
  function bootAfterCleanQuit(rig: Rig) {
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
  }

  test('a dump from one of our own processes still arms and is still attachable', () => {
    const rig = makeRig();
    bootAfterCleanQuit(rig);
    const ownPath = seedMinidump(rig, 'pending/ours.dmp', rig.tick());

    const session = createCrashDetection(rig.deps);
    const armed = session.detectBootCrash();

    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(false);
      expect(armed.context.newMinidumps).toBe(1);
      expect(armed.minidumpAvailable).toBe(true);
    }
    expect(session.newestMinidumpForReport().path).toBe(ownPath);
  });

  test('a dump from a foreign process neither arms nor is attachable', () => {
    const rig = makeRig();
    bootAfterCleanQuit(rig);
    seedMinidump(rig, 'pending/soffice.dmp', rig.tick(), FOREIGN_DUMP);

    const session = createCrashDetection(rig.deps);

    expect(session.detectBootCrash()).toBeNull();
    session.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
    expect(session.newestMinidumpForReport().path).toBeNull();
  });

  test('a bundle-root prefix collision does not read as ownership', () => {
    const rig = makeRig();
    bootAfterCleanQuit(rig);
    seedMinidump(
      rig,
      'pending/lookalike.dmp',
      rig.tick(),
      buildMinidump([`${rig.deps.appBundleRoot}.malicious/Contents/MacOS/OpenKnowledge`]),
    );

    const session = createCrashDetection(rig.deps);

    expect(session.detectBootCrash()).toBeNull();
    expect(session.newestMinidumpForReport().path).toBeNull();
  });

  test('an unparseable dump still arms, but is never attachable', () => {
    const rig = makeRig();
    bootAfterCleanQuit(rig);
    seedMinidump(rig, 'pending/torn.dmp', rig.tick(), UNPARSEABLE_DUMP);

    const session = createCrashDetection(rig.deps);
    const armed = session.detectBootCrash();

    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.newMinidumps).toBe(1);
      expect(armed.minidumpAvailable).toBe(false);
    }
    expect(session.newestMinidumpForReport().path).toBeNull();
  });

  test('a foreign dump does not override machine-level-death suppression', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    seedMinidump(rig, 'pending/soffice.dmp', rig.tick(), FOREIGN_DUMP);

    rig.setBootSessionUuid('boot-epoch-b');
    const session = createCrashDetection(rig.deps);

    expect(session.detectBootCrash()).toBeNull();
  });

  test('a dirty shutdown still prompts when the only fresh dump is foreign', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    seedMinidump(rig, 'pending/soffice.dmp', rig.tick(), FOREIGN_DUMP);

    const armed = createCrashDetection(rig.deps).detectBootCrash();

    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(true);
      expect(armed.context.newMinidumps).toBe(0);
      expect(armed.minidumpAvailable).toBe(false);
    }
  });

  test('the newest OWN dump is attachable even when a newer foreign dump exists', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    const ownPath = seedMinidump(rig, 'completed/ours.dmp', rig.tick());
    seedMinidump(rig, 'pending/soffice.dmp', rig.tick(), FOREIGN_DUMP);

    expect(detection.newestMinidumpForReport().path).toBe(ownPath);
  });

  test('a runtime crash offers no dump when only a foreign dump is on disk', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'completed/soffice.dmp', rig.tick(), FOREIGN_DUMP);

    detection.handleRenderProcessGone({ reason: 'crashed' });

    expect(rig.emitted[0]?.minidumpAvailable).toBe(false);
    expect(detection.newestMinidumpForReport().path).toBeNull();
  });

  test('the report lookup carries the skip counts alongside the dump it found', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'completed/soffice.dmp', rig.tick(), FOREIGN_DUMP);
    seedMinidump(rig, 'completed/torn.dmp', rig.tick(), UNPARSEABLE_DUMP);
    const ownPath = seedMinidump(rig, 'completed/ours.dmp', rig.tick());

    expect(detection.newestMinidumpForReport()).toEqual({
      path: ownPath,
      foreignSkipped: 0,
      unknownSkipped: 0,
    });
  });

  test('an empty-handed report lookup says what it walked past to get there', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'completed/soffice.dmp', rig.tick(), FOREIGN_DUMP);
    seedMinidump(rig, 'completed/torn.dmp', rig.tick(), UNPARSEABLE_DUMP);

    expect(detection.newestMinidumpForReport()).toEqual({
      path: null,
      foreignSkipped: 1,
      unknownSkipped: 1,
    });
  });

  test('the report lookup still stops at the first owned dump', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'completed/soffice.dmp', rig.tick(), FOREIGN_DUMP);
    const ownPath = seedMinidump(rig, 'completed/ours.dmp', rig.tick());
    seedMinidump(rig, 'completed/newer-soffice.dmp', rig.tick(), FOREIGN_DUMP);

    expect(detection.newestMinidumpForReport()).toEqual({
      path: ownPath,
      foreignSkipped: 1,
      unknownSkipped: 0,
    });
  });

  test('a runtime crash says how many foreign dumps it walked past', () => {
    const rig = makeRig();
    const warnLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: () => {},
      warn: (payload: Record<string, unknown>) => {
        warnLines.push(payload);
      },
    };
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'completed/soffice.dmp', rig.tick(), FOREIGN_DUMP);

    detection.handleRenderProcessGone({ reason: 'crashed' });

    expect(
      warnLines.find((line) => line.event === 'crash-detection.render-process-gone')
        ?.deathWindowForeignSkipped,
    ).toBe(1);
  });

  test('a runtime crash counts unreadable dumps apart from foreign ones', () => {
    const rig = makeRig();
    const warnLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: () => {},
      warn: (payload: Record<string, unknown>) => {
        warnLines.push(payload);
      },
    };
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'completed/torn.dmp', rig.tick(), UNPARSEABLE_DUMP);

    detection.handleRenderProcessGone({ reason: 'crashed' });

    const line = warnLines.find((l) => l.event === 'crash-detection.render-process-gone');
    expect(line?.deathWindowUnreadableSkipped).toBe(1);
    expect(line?.deathWindowForeignSkipped).toBe(0);
    expect(rig.emitted[0]?.minidumpAvailable).toBe(false);
  });

  test('an own dump found first is not reported as foreign dumps ignored', () => {
    const rig = makeRig();
    const warnLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: () => {},
      warn: (payload: Record<string, unknown>) => {
        warnLines.push(payload);
      },
    };
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'completed/ours.dmp', rig.tick());

    detection.handleChildProcessGone({ type: 'Utility', reason: 'crashed' });

    const line = warnLines.find((l) => l.event === 'crash-detection.child-process-gone');
    expect(line?.deathWindowForeignSkipped).toBe(0);
    expect(rig.emitted[0]?.minidumpAvailable).toBe(true);
  });

  test('ignored foreign dumps leave a breadcrumb', () => {
    const rig = makeRig();
    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    bootAfterCleanQuit(rig);
    seedMinidump(rig, 'pending/soffice.dmp', rig.tick(), FOREIGN_DUMP);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find(
      (line) => line.event === 'crash-detection.foreign-dumps-ignored',
    );
    expect(breadcrumb?.count).toBe(1);
  });
});

describe('process-level invariants', () => {
  test('crash detection registers no userland uncaughtException handler', () => {
    const before = process.listenerCount('uncaughtException');
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();
    detection.handleRenderProcessGone({ reason: 'crashed' });
    detection.notifyRendererReady();

    expect(process.listenerCount('uncaughtException')).toBe(before);
  });

  test('the crash reporter starts local-only, with upload disabled', () => {
    const calls: Array<{ uploadToServer: boolean }> = [];
    startLocalCrashReporter({
      start(options) {
        calls.push(options);
      },
    });

    expect(calls).toEqual([{ uploadToServer: false }]);
  });
});

describe('the version a boot invitation attributes the crash to', () => {
  test('a dirty shutdown names the crashed version, not the detecting one', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    rig.setAppVersion(DETECTING_VERSION);
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.context.dirtyShutdown).toBe(true);
    expect(armed.crashedAppVersion).toBe(CRASHED_VERSION);
  });

  test('a dirty shutdown keeps its sentinel as witness even with a dump of its own', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const bootId = readSentinel(rig).bootId;
    seedMinidump(rig, 'pending/native.dmp', rig.tick(), rig.ownDumpStamped('0.41.0-beta.4'));

    rig.setAppVersion(DETECTING_VERSION);
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.context.dirtyShutdown).toBe(true);
    expect(armed.eventId).toBe(`boot:${bootId}`);
    expect(armed.crashedAppVersion).toBe(CRASHED_VERSION);
  });

  test('a dump-driven event reads the version stamped inside the dump', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    seedMinidump(rig, 'pending/native.dmp', rig.tick(), rig.ownDumpStamped(CRASHED_VERSION));

    rig.setAppVersion(DETECTING_VERSION);
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.eventId.slice(0, 'boot:dump:'.length)).toBe('boot:dump:');
    expect(armed.context.dirtyShutdown).toBe(false);
    expect(armed.crashedAppVersion).toBe(CRASHED_VERSION);
  });

  test('the dump wins over the sentinel when a reboot makes the event dump-driven', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    seedMinidump(rig, 'pending/native.dmp', rig.tick(), rig.ownDumpStamped('0.41.0-beta.3'));

    rig.setBootSessionUuid('boot-epoch-b');
    rig.setAppVersion(DETECTING_VERSION);
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.eventId.slice(0, 'boot:dump:'.length)).toBe('boot:dump:');
    expect(armed.crashedAppVersion).toBe('0.41.0-beta.3');
  });

  test('the version comes from the dump the event names, not the newest one', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    const ourCrashAt = rig.tick();
    seedMinidump(rig, 'pending/ours.dmp', ourCrashAt, rig.ownDumpStamped(CRASHED_VERSION));
    seedMinidump(
      rig,
      'pending/descendant.dmp',
      rig.tick(),
      buildMinidump(['/Applications/LibreOffice.app/Contents/MacOS/soffice'], {
        annotations: { _version: DETECTING_VERSION },
      }),
    );

    rig.setAppVersion(DETECTING_VERSION);
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.eventId).toBe(`boot:dump:${ourCrashAt.getTime()}`);
    expect(armed.crashedAppVersion).toBe(CRASHED_VERSION);
  });

  test('an unreadable event dump leaves the version unknown and the dump unavailable', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    seedMinidump(rig, 'pending/ours.dmp', rig.tick(), rig.ownDumpStamped(CRASHED_VERSION));
    const tornAt = rig.tick();
    seedMinidump(rig, 'pending/torn.dmp', tornAt, UNPARSEABLE_DUMP);

    rig.setAppVersion(DETECTING_VERSION);
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.eventId).toBe(`boot:dump:${tornAt.getTime()}`);
    expect(armed.crashedAppVersion).toBeUndefined();
    expect(armed.minidumpAvailable).toBe(false);
  });

  test('an unchanged version is still reported, so agreement is legible', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.crashedAppVersion).toBe(CRASHED_VERSION);
    expect(rig.deps.appVersion).toBe(CRASHED_VERSION);
  });

  test('a sentinel written before the field existed still prompts, with no version', () => {
    const rig = makeRig();
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      `${JSON.stringify({ bootId: '1784494925550', startedAt: '2026-07-09T21:02:05.550Z' })}\n`,
    );

    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.eventId).toBe('boot:1784494925550');
    expect(armed.crashedAppVersion).toBeUndefined();
  });

  test('a sentinel version that could forge a report line is refused', () => {
    const rig = makeRig();
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      `${JSON.stringify({
        bootId: '1784494925550',
        startedAt: '2026-07-09T21:02:05.550Z',
        appVersion: `0.41.0${String.fromCharCode(10)}Crash source: something untrue`,
      })}\n`,
    );

    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.crashedAppVersion).toBeUndefined();
  });

  test('a dump carrying no annotations still arms and attaches, with no version', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    seedMinidump(rig, 'pending/native.dmp', rig.tick());

    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.minidumpAvailable).toBe(true);
    expect(armed.crashedAppVersion).toBeUndefined();
  });

  test('a dump whose annotations are unreadable still arms, with no version', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    const corrupt = buildMinidump(
      [
        join(
          rig.deps.appBundleRoot,
          'Contents',
          'Frameworks',
          'OpenKnowledge Helper (Renderer).app',
          'Contents',
          'MacOS',
          'OpenKnowledge Helper (Renderer)',
        ),
      ],
      { annotations: { _version: CRASHED_VERSION }, annotationsRva: 0xffff },
    );
    seedMinidump(rig, 'pending/native.dmp', rig.tick(), corrupt);

    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.minidumpAvailable).toBe(true);
    expect(armed.crashedAppVersion).toBeUndefined();
  });

  test("this session's sentinel records the version now running", () => {
    const rig = makeRig();
    rig.setAppVersion(DETECTING_VERSION);
    createCrashDetection(rig.deps).detectBootCrash();

    expect(readSentinel(rig).appVersion).toBe(DETECTING_VERSION);
  });

  test('the boot breadcrumb carries both versions', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    rig.setAppVersion(DETECTING_VERSION);
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.crashedAppVersion).toBe(CRASHED_VERSION);
    expect(breadcrumb?.detectingAppVersion).toBe(DETECTING_VERSION);
  });

  test('the boot breadcrumb tells an absent version apart from a broken parse', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    seedMinidump(rig, 'pending/native.dmp', rig.tick());

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.crashedAppVersion).toBeNull();
    expect(breadcrumb?.crashedAppVersionParseFailed).toBe(false);
  });

  test('the boot breadcrumb names the accessibility mode the dead session ran with', () => {
    const mode = 'kNativeAPIs | kWebContents | kInlineTextBoxes | kExtendedPropert';
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    seedMinidump(
      rig,
      'pending/native.dmp',
      rig.tick(),
      rig.ownDumpWithAxMode(CRASHED_VERSION, mode),
    );

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.crashedAccessibilityMode).toBe(mode);
    expect(breadcrumb?.crashedAccessibilityModeParseFailed).toBe(false);
    expect(breadcrumb?.crashedAppVersion).toBe(CRASHED_VERSION);
  });

  test('a sentinel-driven boot with no dump omits the accessibility fields entirely', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.dirtyShutdown).toBe(true);
    expect(breadcrumb).not.toHaveProperty('crashedAccessibilityMode');
    expect(breadcrumb).not.toHaveProperty('crashedAccessibilityModeParseFailed');
  });

  test('a dump carrying no accessibility mode logs null, not a missing field', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    seedMinidump(rig, 'pending/native.dmp', rig.tick(), rig.ownDumpStamped(CRASHED_VERSION));

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb).toHaveProperty('crashedAccessibilityMode');
    expect(breadcrumb?.crashedAccessibilityMode).toBeNull();
    expect(breadcrumb?.crashedAccessibilityModeParseFailed).toBe(false);
  });

  test('a foreign dump does not make the event dump-driven', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    seedMinidump(
      rig,
      'pending/foreign.dmp',
      rig.tick(),
      buildMinidump(['/Applications/LibreOffice.app/Contents/MacOS/soffice'], {
        annotations: { _version: '9.9.9' },
      }),
    );

    rig.setAppVersion(DETECTING_VERSION);
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.context.dirtyShutdown).toBe(true);
    expect(armed.crashedAppVersion).toBe(CRASHED_VERSION);
  });
});

describe('when a boot invitation says the dead session stopped', () => {
  test('the boot breadcrumb dates the dead session to its last heartbeat', () => {
    const rig = makeRig();
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    rig.advance(5 * 60_000);
    dying.noteAlive();
    const lastAliveAt = readSentinel(rig).lastAliveAt;
    expect(lastAliveAt).toBeDefined();

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.lastAliveAt).toBe(lastAliveAt);
    expect(breadcrumb?.suspendedAt).toBeNull();
    expect(breadcrumb?.pendingOsShutdownAt).toBeNull();
    expect(breadcrumb).toHaveProperty('attemptedInstall');
    expect(breadcrumb?.attemptedInstall).toBeNull();
  });

  test('a sentinel written before the liveness fields existed logs them as null', () => {
    const rig = makeRig();
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      `${JSON.stringify({ bootId: '1784494925550', startedAt: '2026-07-09T21:02:05.550Z' })}\n`,
    );

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb).toHaveProperty('lastAliveAt');
    expect(breadcrumb).toHaveProperty('suspendedAt');
    expect(breadcrumb).toHaveProperty('pendingOsShutdownAt');
    expect(breadcrumb?.lastAliveAt).toBeNull();
    expect(breadcrumb?.suspendedAt).toBeNull();
    expect(breadcrumb?.pendingOsShutdownAt).toBeNull();
  });

  test('a dump-driven arming after a death asleep carries the suspend marker', () => {
    const rig = makeRig();
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    dying.noteSuspend();
    const { lastAliveAt, suspendedAt } = readSentinel(rig);
    expect(suspendedAt).toBeDefined();
    expect(lastAliveAt).toBeDefined();
    seedMinidump(rig, 'pending/native.dmp', rig.tick());

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.eventId).toMatch(/^boot:dump:/);
    expect(armed.context.dirtyShutdown).toBe(false);

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.suspendedAt).toBe(suspendedAt);
    expect(breadcrumb?.lastAliveAt).toBe(lastAliveAt);
    expect(breadcrumb?.pendingOsShutdownAt).toBeNull();
  });

  test('a dump-driven arming after an announced OS shutdown carries that marker', () => {
    const rig = makeRig();
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    dying.noteOsShutdown();
    const pendingOsShutdownAt = readSentinel(rig).pendingOsShutdownAt;
    expect(pendingOsShutdownAt).toBeDefined();
    seedMinidump(rig, 'pending/native.dmp', rig.tick());

    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    expect(armed.eventId).toMatch(/^boot:dump:/);
    expect(armed.context.dirtyShutdown).toBe(false);

    const breadcrumb = infoLines.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.pendingOsShutdownAt).toBe(pendingOsShutdownAt);
    expect(breadcrumb?.suspendedAt).toBeNull();
  });
});

describe('non-crash minidumps', () => {
  function afterCleanQuit(rig: Rig): void {
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
  }

  test('a clean quit whose only fresh dump is a snapshot arms nothing', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    seedMinidump(rig, 'pending/watchdog.dmp', rig.tick(), rig.ownDumpSimulated);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
  });

  test('a real crash still arms even when a snapshot sits alongside it', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const crashedAt = rig.tick();
    seedMinidump(rig, 'pending/real.dmp', crashedAt);
    seedMinidump(rig, 'pending/watchdog.dmp', rig.tick(), rig.ownDumpSimulated);

    expect(bootInvite(createCrashDetection(rig.deps).detectBootCrash()).eventId).toBe(
      `boot:dump:${crashedAt.getTime()}`,
    );
  });

  test('an unreadable dump still arms — indeterminate is not a non-crash', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    seedMinidump(rig, 'pending/torn.dmp', rig.tick(), UNPARSEABLE_DUMP);

    expect(createCrashDetection(rig.deps).detectBootCrash()).not.toBeNull();
  });

  test.each<NodeJS.Platform>(['linux', 'win32'])(
    'on %s the snapshot still arms, because the predicate is gated off there',
    (platform) => {
      const rig = makeRig();
      rig.deps.platform = platform;
      afterCleanQuit(rig);
      seedMinidump(rig, 'pending/watchdog.dmp', rig.tick(), rig.ownDumpSimulated);

      expect(createCrashDetection(rig.deps).detectBootCrash()).not.toBeNull();
    },
  );

  test('a snapshot alone offers no dump to attach', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'pending/watchdog.dmp', rig.tick(), rig.ownDumpSimulated);

    detection.handleRenderProcessGone({ reason: 'crashed', exitCode: 5 });

    expect(rig.emitted.at(-1)?.minidumpAvailable).toBe(false);
    expect(detection.newestMinidumpForReport().path).toBeNull();
  });

  test('a newer snapshot does not shadow the real crash dump being reported', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    const realPath = seedMinidump(rig, 'pending/real.dmp', rig.tick());
    seedMinidump(rig, 'pending/watchdog.dmp', rig.tick(), rig.ownDumpSimulated);

    expect(detection.newestMinidumpForReport().path).toBe(realPath);
  });

  test('skipped snapshots are counted apart from foreign and unreadable ones', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    seedMinidump(rig, 'pending/watchdog.dmp', rig.tick(), rig.ownDumpSimulated);

    detection.handleRenderProcessGone({ reason: 'crashed', exitCode: 5 });

    const logged = rig.warnings.at(-1);
    expect(logged?.deathWindowSnapshotSkipped).toBe(1);
    expect(logged?.deathWindowForeignSkipped).toBe(0);
    expect(logged?.deathWindowUnreadableSkipped).toBe(0);
  });
});

describe('auto-update install kill suppression', () => {
  const IN_FLIGHT: InstallInFlight = {
    attemptedVersion: '0.61.3',
    handoffAt: Date.parse('2026-08-23T23:10:28.727Z'),
    recordedHandoff: true,
  };

  test('a session the installer killed never prompts', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    rig.setInstallInFlight(IN_FLIGHT);

    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
  });

  test('suppression logs a breadcrumb naming the attempted version', () => {
    const rig = makeRig();
    const infoLines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        infoLines.push(payload);
      },
      warn: () => {},
    };
    createCrashDetection(rig.deps).detectBootCrash();

    rig.setInstallInFlight(IN_FLIGHT);
    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = infoLines.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb?.reason).toBe('update-install');
    expect(breadcrumb?.attemptedInstall).toBe('0.61.3');
    expect(breadcrumb?.recordedHandoff).toBe(true);
    expect(breadcrumb?.handoffAtIso).toBe('2026-08-23T23:10:28.727Z');
  });

  test('a fresh minidump still prompts through an install kill', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    seedMinidump(rig, 'pending/native-crash.dmp', rig.tick());
    rig.setInstallInFlight(IN_FLIGHT);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.newMinidumps).toBe(1);
    }
  });

  test('a dirty shutdown with no install in flight prompts exactly as before', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    rig.setInstallInFlight(null);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(armed?.kind).toBe('boot');
    if (armed?.kind === 'boot') {
      expect(armed.context.dirtyShutdown).toBe(true);
    }
  });

  test('the win32 installer-swap shape is suppressed', () => {
    const rig = makeRig();
    rig.deps.platform = 'win32';
    rig.setAppVersion('0.58.8');
    createCrashDetection(rig.deps).detectBootCrash();

    rig.setInstallInFlight(IN_FLIGHT);
    rig.setAppVersion('0.61.3');
    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
  });

  test('a staging-fallback handoff suppresses too', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    rig.setInstallInFlight({ ...IN_FLIGHT, recordedHandoff: false });

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
  });

  test('an absent reader leaves every existing verdict unchanged', () => {
    const rig = makeRig();
    rig.deps.installInFlight = undefined;
    createCrashDetection(rig.deps).detectBootCrash();

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(armed?.kind).toBe('boot');
  });
});

function committedInstallOf(version: string, handoffAt: number): AppState {
  return {
    ...emptyState(),
    versionPendingInstall: version,
    attemptedInstall: version,
    attemptedInstallHandoffAt: handoffAt,
    versionPendingInstallStagedAt: handoffAt - 60_000,
    attemptedInstallDeferredBoots: 0,
  };
}

function stagedButNeverCommittedOf(version: string, stagedAt: number): AppState {
  return {
    ...emptyState(),
    versionPendingInstall: version,
    attemptedInstall: version,
    attemptedInstallHandoffAt: null,
    versionPendingInstallStagedAt: stagedAt,
    attemptedInstallDeferredBoots: 0,
  };
}

function wireRealUpdater(rig: Rig, state: AppState): void {
  rig.deps.installInFlight = (span) =>
    installWasInFlightDuring(state, span, state.versionPendingInstallStagedAt);
}

describe('the instant the install-kill question is asked in', () => {
  const ATTEMPTED = '0.61.3';
  const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

  const committedInstall = (handoffAt: number): AppState =>
    committedInstallOf(ATTEMPTED, handoffAt);

  const stagedButNeverCommitted = (stagedAt: number): AppState =>
    stagedButNeverCommittedOf(ATTEMPTED, stagedAt);

  test('an install in flight when the previous session died stays suppressed however late the reopen', () => {
    const rig = makeRig();
    wireRealUpdater(rig, committedInstall(rig.nowMs()));
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(TWO_HOURS_MS);

    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
  });

  test('the same install kill is still suppressed when the user reopens promptly', () => {
    const rig = makeRig();
    wireRealUpdater(rig, committedInstall(rig.nowMs()));
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(5 * 60_000);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
  });

  test('a dirty shutdown with nothing committed still prompts however late the reopen', () => {
    const rig = makeRig();
    wireRealUpdater(rig, emptyState());
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(TWO_HOURS_MS);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('a clean quit inside an install window arms nothing, with no death to date', () => {
    const rig = makeRig();
    wireRealUpdater(rig, committedInstall(rig.nowMs()));
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();

    rig.advance(TWO_HOURS_MS);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    expect(rig.emitted).toHaveLength(0);
  });

  test('a torn sentinel carries no death to anchor to, so a late reopen still prompts', () => {
    const rig = makeRig();
    wireRealUpdater(rig, committedInstall(rig.nowMs()));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(rig.deps.sentinelPath, 'torn-write-not-json');

    rig.advance(TWO_HOURS_MS);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('a torn sentinel on a prompt reopen keeps the suppression it has today', () => {
    const rig = makeRig();
    wireRealUpdater(rig, committedInstall(rig.nowMs()));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(rig.deps.sentinelPath, 'torn-write-not-json');

    rig.advance(5 * 60_000);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
  });

  test('a sentinel written before the liveness fields existed still suppresses a prompt reopen', () => {
    const rig = makeRig();
    const prevBootedAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(prevBootedAt));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(prevBootedAt),
        startedAt: new Date(prevBootedAt).toISOString(),
      }),
    );

    rig.advance(5 * 60_000);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
  });

  test('a handoff stamped after the previous session stopped heartbeating still suppresses', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const lastAliveMs = Date.parse(readSentinel(rig).lastAliveAt ?? '');

    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS - 15_000);
    const handoffAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(handoffAt));
    expect(handoffAt).toBeGreaterThan(lastAliveMs);

    rig.advance(5 * 60_000);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
  });

  test('a sentinel dated only by when its session started collapses onto this boot', () => {
    const rig = makeRig();
    const prevBootedAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(prevBootedAt - 5 * 60_000));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(prevBootedAt),
        startedAt: new Date(prevBootedAt).toISOString(),
      }),
    );

    rig.advance(TWO_HOURS_MS);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('an unreadable last-alive stamp reads as no heartbeat at all', () => {
    const rig = makeRig();
    const prevBootedAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(prevBootedAt - 5 * 60_000));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(prevBootedAt),
        startedAt: new Date(prevBootedAt).toISOString(),
        lastAliveAt: 'not-a-date',
        appVersion: CRASHED_VERSION,
      }),
    );

    rig.advance(TWO_HOURS_MS);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('an unreadable last-alive stamp still renders a suppression breadcrumb', () => {
    const rig = makeRig();
    const prevBootedAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(prevBootedAt));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(prevBootedAt),
        startedAt: new Date(prevBootedAt).toISOString(),
        lastAliveAt: 'not-a-date',
        appVersion: CRASHED_VERSION,
      }),
    );

    rig.advance(5 * 60_000);
    const lines = captureInfo(rig);
    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();

    const breadcrumb = suppressionBreadcrumb(lines);
    expect(breadcrumb.deathFromSource).toBe('detected-at');
    expect(breadcrumb.deathFrom).toBe(new Date(rig.nowMs()).toISOString());
  });

  test('an unreadable last-alive stamp does not clear the staleness bound', () => {
    const rig = makeRig();
    const prevBootedAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(prevBootedAt - 45 * 60_000));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(prevBootedAt),
        startedAt: new Date(prevBootedAt).toISOString(),
        lastAliveAt: 'not-a-date',
        appVersion: CRASHED_VERSION,
      }),
    );

    rig.advance(TWO_HOURS_MS);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('a handoff stamped after the last heartbeat still suppresses a late reopen', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const lastAliveMs = Date.parse(readSentinel(rig).lastAliveAt ?? '');
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS - 15_000);
    const handoffAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(handoffAt));
    expect(handoffAt).toBeGreaterThan(lastAliveMs);

    rig.advance(TWO_HOURS_MS);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
  });

  test('a commit no live process recorded still suppresses a prompt reopen', () => {
    const rig = makeRig();
    wireRealUpdater(rig, stagedButNeverCommitted(rig.nowMs()));
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(5 * 60_000);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
  });

  test('a commit no live process recorded does not widen the span', () => {
    const rig = makeRig();
    wireRealUpdater(rig, stagedButNeverCommitted(rig.nowMs()));
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(TWO_HOURS_MS);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('a staged install whose window closed before the death still prompts', () => {
    const rig = makeRig();
    wireRealUpdater(rig, stagedButNeverCommitted(rig.nowMs() - 45 * 60_000));
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(TWO_HOURS_MS);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  function captureInfo(rig: Rig): Array<Record<string, unknown>> {
    const lines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        lines.push(payload);
      },
      warn: (payload: Record<string, unknown>) => {
        rig.warnings.push(payload);
      },
    };
    return lines;
  }

  function suppressionBreadcrumb(lines: Array<Record<string, unknown>>) {
    const line = lines.find((l) => l.event === 'crash-detection.machine-level-death');
    expect(line).toBeDefined();
    return line as Record<string, unknown>;
  }

  test('a suppression names the handoff it accepted and the tier that dated the span', () => {
    const rig = makeRig();
    const handoffAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(handoffAt));
    createCrashDetection(rig.deps).detectBootCrash();
    const lastAliveMs = Date.parse(readSentinel(rig).lastAliveAt ?? '');

    rig.advance(TWO_HOURS_MS);
    const lines = captureInfo(rig);
    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();

    const breadcrumb = suppressionBreadcrumb(lines);
    expect(breadcrumb.handoffAtIso).toBe(new Date(handoffAt).toISOString());
    expect(breadcrumb.deathFromSource).toBe('last-alive');
    expect(breadcrumb.deathFrom).toBe(new Date(lastAliveMs).toISOString());
    expect(breadcrumb.deathSpanMs).toBe(rig.nowMs() - lastAliveMs);
  });

  test('a heartbeat postdating this boot collapses the span without inverting it', () => {
    const rig = makeRig();
    const handoffAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(handoffAt));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    const impossibleLastAlive = rig.nowMs() + 3 * 60 * 60 * 1000;
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(rig.nowMs()),
        startedAt: new Date(rig.nowMs()).toISOString(),
        lastAliveAt: new Date(impossibleLastAlive).toISOString(),
        appVersion: CRASHED_VERSION,
      }),
    );

    rig.advance(5 * 60_000);
    const lines = captureInfo(rig);
    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();

    const breadcrumb = suppressionBreadcrumb(lines);
    expect(breadcrumb.deathSpanMs).toBe(0);
    expect(breadcrumb.deathFrom).toBe(new Date(impossibleLastAlive).toISOString());
    expect(Date.parse(breadcrumb.detectedAt as string)).toBeLessThan(impossibleLastAlive);
    expect(breadcrumb.deathFromSource).toBe('last-alive');
  });

  test('a fresh dump inside an install window prompts and names the attempt', () => {
    const rig = makeRig();
    wireRealUpdater(rig, committedInstall(rig.nowMs()));
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(5 * 60_000);
    seedMinidump(rig, 'faulted.dmp', new Date(rig.nowMs()));
    const lines = captureInfo(rig);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(false);
    const boot = lines.find((l) => l.event === 'crash-detection.boot');
    expect(boot?.attemptedInstall).toBe(ATTEMPTED);
  });

  test('a torn sentinel says the span collapsed onto this boot, and warns', () => {
    const rig = makeRig();
    wireRealUpdater(rig, committedInstall(rig.nowMs()));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(rig.deps.sentinelPath, 'torn-write-not-json');

    rig.advance(5 * 60_000);
    const lines = captureInfo(rig);
    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();

    expect(suppressionBreadcrumb(lines).deathFromSource).toBe('detected-at');
    expect(rig.warnings.map((w) => w.event)).toContain('crash-detection.sentinel-parse-failed');
  });

  test('a sentinel that exists but cannot be read warns rather than passing as absent', () => {
    const rig = makeRig();
    mkdirSync(rig.deps.sentinelPath, { recursive: true });

    const armed = createCrashDetection(rig.deps).detectBootCrash();

    const warn = rig.warnings.find((w) => w.event === 'crash-detection.sentinel-read-failed');
    expect(warn).toBeDefined();
    const errno = (warn?.err as NodeJS.ErrnoException | undefined)?.code;
    expect(errno).toBeDefined();
    expect(errno).not.toBe('ENOENT');
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('the heartbeat outranks the start of the session when the two straddle the grace', () => {
    const rig = makeRig();
    const prevBootedAt = rig.nowMs();
    wireRealUpdater(rig, committedInstall(prevBootedAt - 60_000));
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    const diedAt = prevBootedAt + 8 * 60 * 60 * 1000;
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(prevBootedAt),
        startedAt: new Date(prevBootedAt).toISOString(),
        lastAliveAt: new Date(diedAt).toISOString(),
        appVersion: CRASHED_VERSION,
      }),
    );

    rig.advance(9 * 60 * 60 * 1000);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });
});

describe('dumps of deaths the app declined to prompt for', () => {
  test('a swallowed GPU death does not come back as a boot prompt', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    expect(rig.emitted).toHaveLength(0);
    const declinedAt = new Date(rig.nowMs());
    const dumpAt = new Date(declinedAt.getTime() + 5_000);
    seedMinidump(rig, 'completed/gpu.dmp', dumpAt, rig.ownDumpWithProcessType('gpu-process'));
    sessionA.markCleanQuit();

    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    expect(rig.infos).toContainEqual(
      expect.objectContaining({
        event: 'crash-detection.dump-retired',
        dumpMtimeAt: dumpAt.toISOString(),
        declinedAt: declinedAt.toISOString(),
        processType: 'gpu-process',
      }),
    );
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
    sessionB.markCleanQuit();

    const sessionC = createCrashDetection(rig.deps);
    expect(sessionC.detectBootCrash()).toBeNull();
    sessionC.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
  });

  test('the same dump still prompts when no death was declined', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();
    seedMinidump(
      rig,
      'completed/gpu.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    sessionA.markCleanQuit();

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(false);
    expect(rig.infos).not.toContainEqual(
      expect.objectContaining({ event: 'crash-detection.dump-beside-decline-unclassified' }),
    );
  });

  test('a renderer dump beside a declined GPU death is a different crash and still prompts', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    seedMinidump(
      rig,
      'completed/renderer.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('renderer'),
    );
    sessionA.markCleanQuit();

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(false);
    expect(rig.infos).not.toContainEqual(
      expect.objectContaining({ event: 'crash-detection.dump-beside-decline-unclassified' }),
    );
  });

  test('a GPU dump written long after the declined death is a separate incident', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    rig.advance(4 * 60_000);
    seedMinidump(
      rig,
      'completed/gpu-later.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    sessionA.markCleanQuit();

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(false);
  });

  test('a dump that names no process type still prompts, because the main process names none', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    seedMinidump(rig, 'completed/unannotated.dmp', new Date(rig.nowMs()));
    sessionA.markCleanQuit();

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(false);
    expect(rig.infos).toContainEqual(
      expect.objectContaining({
        event: 'crash-detection.dump-beside-decline-unclassified',
        unnamed: 1,
        parseFailed: 0,
      }),
    );
  });

  test('a dump whose annotation read throws is counted apart from one that says nothing', async () => {
    const CRASHPAD_INFO_MODULE_LIST_PREFIX_BYTES = 52;
    const rig = makeRig();
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.resetModules();
    vi.doMock('node:fs', () => ({
      ...realFs,
      readSync: (
        fd: number,
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: number,
      ) => {
        if (length === CRASHPAD_INFO_MODULE_LIST_PREFIX_BYTES)
          throw new Error('crashpad layout moved');
        return realFs.readSync(fd, buffer, offset, length, position);
      },
    }));
    try {
      const mocked = await import('./crash-detection.ts');
      const sessionA = mocked.createCrashDetection(rig.deps);
      expect(sessionA.detectBootCrash()).toBeNull();

      sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
      seedMinidump(
        rig,
        'completed/gpu.dmp',
        new Date(rig.nowMs()),
        rig.ownDumpWithProcessType('gpu-process'),
      );
      sessionA.markCleanQuit();

      const sessionB = mocked.createCrashDetection(rig.deps);
      expect(bootInvite(sessionB.detectBootCrash()).context.dirtyShutdown).toBe(false);
      expect(rig.infos).toContainEqual(
        expect.objectContaining({
          event: 'crash-detection.dump-beside-decline-unclassified',
          unnamed: 0,
          parseFailed: 1,
        }),
      );
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  test('a retired dump is still offered to a report the user opens themselves', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    seedMinidump(
      rig,
      'completed/gpu.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    sessionA.markCleanQuit();

    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    expect(sessionB.newestMinidumpForReport().path).not.toBeNull();
  });

  test('a boot invitation omits a dump retired for another event', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    seedMinidump(
      rig,
      'completed/gpu.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(armed.context.dirtyShutdown).toBe(true);
    expect(armed.context.newMinidumps).toBe(0);
    expect(armed.minidumpAvailable).toBe(false);
  });

  test('a threshold death that lost the invite slot still prompts at the next boot', () => {
    const rig = makeRig();
    const session = createCrashDetection(rig.deps);
    expect(session.detectBootCrash()).toBeNull();
    rig.setRendererAvailable(false);

    session.handleChildProcessGone({ type: 'utility', reason: 'crashed' });
    session.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    session.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    session.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    seedMinidump(
      rig,
      'completed/gpu-third.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    session.markCleanQuit();

    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(armed.context.newMinidumps).toBe(1);
  });

  test('the version comes from the arming dump, not from a newer retired one', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    const armingAt = new Date(rig.nowMs());
    seedMinidump(rig, 'completed/renderer.dmp', armingAt, rig.ownDumpStamped(CRASHED_VERSION));
    rig.advance(1_000);
    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    seedMinidump(
      rig,
      'completed/gpu.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process', BLIP_VERSION),
    );
    sessionA.markCleanQuit();

    rig.setAppVersion(DETECTING_VERSION);
    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(armed.context.newMinidumps).toBe(1);
    expect(armed.eventId).toBe(`boot:dump:${armingAt.getTime()}`);
    expect(armed.crashedAppVersion).toBe(CRASHED_VERSION);
  });

  test('a record outlives the boot that used it, because its dump does too', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    seedMinidump(
      rig,
      'completed/gpu.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    sessionA.markCleanQuit();

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    const stored = JSON.parse(readFileSync(rig.deps.ackStorePath, 'utf8')) as {
      declinedDeaths: { processType: string }[];
    };
    expect(stored.declinedDeaths).toHaveLength(1);
  });

  test('the cap covers a day of the fastest within-session cadence that never prompts', () => {
    const SUSTAINED_HOURS = 24;
    const declinesPerHour = 3_600_000 / (GPU_CRASH_WINDOW_MS / (GPU_CRASH_INVITE_THRESHOLD - 1));
    expect(MAX_DECLINED_DEATHS).toBeGreaterThanOrEqual(SUSTAINED_HOURS * declinesPerHour);
  });

  test('the record list is capped, dropping the oldest first', () => {
    const rig = makeRig();
    const seededAt: string[] = [];
    for (let i = 0; i < MAX_DECLINED_DEATHS - 1; i++) {
      seededAt.push(new Date(rig.nowMs() - (MAX_DECLINED_DEATHS - i) * 6 * 60_000).toISOString());
    }
    mkdirSync(dirname(rig.deps.ackStorePath), { recursive: true });
    writeFileSync(
      rig.deps.ackStorePath,
      JSON.stringify({
        ackedEventIds: [],
        minidumpBaselineAt: new Date(rig.nowMs() - MAX_DECLINED_DEATHS * 12 * 60_000).toISOString(),
        declinedDeaths: seededAt.map((at) => ({ at, processType: 'gpu-process' })),
      }),
    );
    const session = createCrashDetection(rig.deps);
    expect(session.detectBootCrash()).toBeNull();
    const oldestAt = seededAt[0] ?? '';

    rig.advance(6 * 60_000);
    session.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    rig.advance(6 * 60_000);
    session.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });

    const stored = JSON.parse(readFileSync(rig.deps.ackStorePath, 'utf8')) as {
      declinedDeaths: { at: string }[];
    };
    expect(stored.declinedDeaths).toHaveLength(MAX_DECLINED_DEATHS);
    expect(stored.declinedDeaths.map((d) => d.at)).not.toContain(oldestAt);

    const evictedAt = new Date(Date.parse(oldestAt));
    seedMinidump(
      rig,
      'completed/evicted.dmp',
      evictedAt,
      rig.ownDumpWithProcessType('gpu-process'),
    );
    const survivingAt = new Date(Date.parse(stored.declinedDeaths.at(-1)?.at ?? ''));
    seedMinidump(
      rig,
      'completed/surviving.dmp',
      survivingAt,
      rig.ownDumpWithProcessType('gpu-process'),
    );
    session.markCleanQuit();

    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(armed.context.newMinidumps).toBe(1);
    expect(armed.eventId).toBe(`boot:dump:${evictedAt.getTime()}`);
  });

  test('acking drops the records the new baseline has already made moot', () => {
    const rig = makeRig();
    const session = createCrashDetection(rig.deps);
    expect(session.detectBootCrash()).toBeNull();

    session.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    const staleAt = new Date(rig.nowMs()).toISOString();
    rig.advance(10 * 60_000);
    session.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    const recentAt = new Date(rig.nowMs()).toISOString();
    session.ack('crash:child:whatever');

    const stored = JSON.parse(readFileSync(rig.deps.ackStorePath, 'utf8')) as {
      declinedDeaths: { at: string }[];
    };
    expect(stored.declinedDeaths.map((d) => d.at)).toEqual([recentAt]);
    expect(stored.declinedDeaths.map((d) => d.at)).not.toContain(staleAt);
  });

  test('a GPU that crossed the invite threshold is still reported after an unanswered prompt', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();

    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    expect(rig.emitted).toHaveLength(1);
    seedMinidump(
      rig,
      'completed/gpu-third.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    sessionA.markCleanQuit();

    expect(rig.infos).toContainEqual(
      expect.objectContaining({
        event: 'crash-detection.declined-deaths-cleared',
        processType: 'gpu-process',
        cleared: 2,
      }),
    );

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(false);
  });

  test('an ack store written before this field reads as no declined deaths, not as corruption', () => {
    const rig = makeRig();
    const baselineAt = new Date(rig.nowMs()).toISOString();
    mkdirSync(dirname(rig.deps.ackStorePath), { recursive: true });
    writeFileSync(
      rig.deps.ackStorePath,
      `${JSON.stringify({ ackedEventIds: [], minidumpBaselineAt: baselineAt })}\n`,
    );
    rig.advance(60_000);
    seedMinidump(rig, 'completed/fresh.dmp', new Date(rig.nowMs()));

    const detection = createCrashDetection(rig.deps);
    expect(bootInvite(detection.detectBootCrash()).context.dirtyShutdown).toBe(false);
    detection.ack('boot:some-event');
    expect(JSON.parse(readFileSync(rig.deps.ackStorePath, 'utf8')) as unknown).toMatchObject({
      declinedDeaths: [],
    });
  });
});

describe('dumps written during the teardown an update handoff started', () => {
  const SHADOW_ATTEMPTED = '0.66.2';

  function primeThenHandoff(rig: Rig): number {
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    return rig.nowMs();
  }

  function seedFreshDump(rig: Rig, relPath: string, offsetFromHandoffMs: number): Date {
    const handoffAt = primeThenHandoff(rig);
    rig.setInstallInFlight({
      attemptedVersion: SHADOW_ATTEMPTED,
      handoffAt,
      recordedHandoff: true,
    });
    const dumpAt = new Date(handoffAt + offsetFromHandoffMs);
    seedMinidump(rig, relPath, dumpAt);
    return dumpAt;
  }

  test('a dump stamped inside the teardown window does not arm a prompt', () => {
    const rig = makeRig();
    const handoffAt = primeThenHandoff(rig);
    wireRealUpdater(rig, committedInstallOf(SHADOW_ATTEMPTED, handoffAt));
    const dumpAt = new Date(handoffAt + 1_671);
    seedMinidump(rig, 'completed/teardown.dmp', dumpAt);

    const detection = createCrashDetection(rig.deps);
    expect(detection.detectBootCrash()).toBeNull();
    expect(rig.infos).toContainEqual(
      expect.objectContaining({
        event: 'crash-detection.dump-handoff-shadowed',
        dumpMtimeAt: dumpAt.toISOString(),
        handoffAt: new Date(handoffAt).toISOString(),
        teardownWindowMs: HANDOFF_TEARDOWN_WINDOW_MS,
        attemptedInstall: SHADOW_ATTEMPTED,
      }),
    );
    detection.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
  });

  test('an unreadable dump inside the window still arms — the shadow stays fail-open', () => {
    const rig = makeRig();
    const handoffAt = primeThenHandoff(rig);
    wireRealUpdater(rig, committedInstallOf(SHADOW_ATTEMPTED, handoffAt));
    seedMinidump(rig, 'completed/torn.dmp', new Date(handoffAt + 1_671), UNPARSEABLE_DUMP);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.newMinidumps).toBe(1);
  });

  test('a dump stamped past the teardown window still arms — the install was live, not quitting', () => {
    const rig = makeRig();
    seedFreshDump(rig, 'completed/later.dmp', HANDOFF_TEARDOWN_WINDOW_MS + 1_000);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.newMinidumps).toBe(1);
  });

  test('a dump stamped before the handoff still arms — the death preceded the quit', () => {
    const rig = makeRig();
    seedFreshDump(rig, 'completed/real.dmp', -60_000);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.newMinidumps).toBe(1);
  });

  test('a staging-fallback handoff shadows nothing — only a recorded commit bounds it', () => {
    const rig = makeRig();
    const stagedAt = primeThenHandoff(rig);
    wireRealUpdater(rig, stagedButNeverCommittedOf(SHADOW_ATTEMPTED, stagedAt));
    seedMinidump(rig, 'completed/after-staging.dmp', new Date(stagedAt + 1_671));

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.newMinidumps).toBe(1);
  });

  test('with no install in flight a dump arms exactly as before', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    seedMinidump(rig, 'completed/plain.dmp', new Date(rig.nowMs()));

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.newMinidumps).toBe(1);
  });
});

describe('staleness bounds on the crash reporter', () => {
  function seedSentinel(rig: Rig, lastAliveMs: number, bootSessionUuid?: string): void {
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(lastAliveMs),
        startedAt: new Date(lastAliveMs).toISOString(),
        lastAliveAt: new Date(lastAliveMs).toISOString(),
        appVersion: CRASHED_VERSION,
        ...(bootSessionUuid === undefined ? {} : { bootSessionUuid }),
      }),
    );
  }

  test('an invitation nobody answered past the bound is dropped undelivered', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    rig.setRendererAvailable(false);
    seedMinidump(rig, 'completed/fresh.dmp', new Date(rig.nowMs()));
    const detection = createCrashDetection(rig.deps);
    expect(detection.detectBootCrash()).not.toBeNull();

    rig.setRendererAvailable(true);
    rig.advance(INVITE_EXPIRE_AFTER_MS);
    detection.notifyRendererReady();

    expect(rig.emitted).toHaveLength(0);
    expect(rig.infos).toContainEqual(
      expect.objectContaining({ event: 'crash-detection.invitation-expired' }),
    );
  });

  test('an invitation answered inside the bound is still delivered', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    rig.setRendererAvailable(false);
    seedMinidump(rig, 'completed/fresh.dmp', new Date(rig.nowMs()));
    const detection = createCrashDetection(rig.deps);
    expect(detection.detectBootCrash()).not.toBeNull();

    rig.setRendererAvailable(true);
    rig.advance(INVITE_EXPIRE_AFTER_MS / 2);
    detection.notifyRendererReady();

    expect(rig.emitted).toHaveLength(1);
  });

  test('a sentinel older than the staleness bound suppresses the dirty-shutdown prompt', () => {
    const rig = makeRig();
    seedSentinel(rig, rig.nowMs());
    rig.advance(STALE_CRASH_AFTER_MS);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    expect(rig.infos).toContainEqual(
      expect.objectContaining({
        event: 'crash-detection.machine-level-death',
        reason: 'stale-crash',
        class: 'stale',
        machineCause: null,
      }),
    );
  });

  test('a reboot older than the bound suppresses as external, naming the machine cause', () => {
    const rig = makeRig();
    const bootedAt = rig.nowMs();
    seedSentinel(rig, bootedAt, 'boot-epoch-a');
    rig.advance(STALE_CRASH_AFTER_MS);
    rig.setBootSessionUuid('boot-epoch-b');

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    expect(rig.infos).toContainEqual(
      expect.objectContaining({
        event: 'crash-detection.machine-level-death',
        reason: 'system-reboot',
        class: 'external',
        machineCause: 'system-reboot',
      }),
    );
  });

  test('a future-dated heartbeat cannot date a death, so it neither ages nor stamps it', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    seedSentinel(rig, rig.nowMs() + 3 * 60 * 60_000);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
    expect(bootInvite(armed).crashedAt).toBeUndefined();
    expect(rig.infos).not.toContainEqual(
      expect.objectContaining({ event: 'crash-detection.machine-level-death' }),
    );
  });

  test('a stale sentinel with a fresh dump still arms, as the dump-driven variant', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    seedSentinel(rig, rig.nowMs());
    rig.advance(STALE_CRASH_AFTER_MS);
    const dumpAt = new Date(rig.nowMs());
    seedMinidump(rig, 'completed/fresh.dmp', dumpAt);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(false);
    expect(bootInvite(armed).crashedAt).toBe(dumpAt.toISOString());
  });

  test('a dump older than the staleness bound no longer arms on every launch', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    seedMinidump(rig, 'completed/ancient.dmp', new Date(rig.nowMs()));
    rig.advance(STALE_CRASH_AFTER_MS);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    expect(rig.infos).toContainEqual(
      expect.objectContaining({
        event: 'crash-detection.machine-level-death',
        reason: 'stale-crash',
        deathAtSource: 'dump-mtime',
      }),
    );
  });

  test('a dump inside the bound arms as before', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    seedMinidump(rig, 'completed/recent.dmp', new Date(rig.nowMs()));
    rig.advance(STALE_CRASH_AFTER_MS / 2);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.newMinidumps).toBe(1);
  });

  test('an aged-out dump never dates a death the heartbeat says was seconds ago', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    seedMinidump(rig, 'completed/ancient.dmp', new Date(rig.nowMs()));
    rig.advance(STALE_CRASH_AFTER_MS + 60 * 60_000);
    const lastAliveMs = rig.nowMs();
    seedSentinel(rig, lastAliveMs);
    rig.advance(60_000);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(rig.infos).not.toContainEqual(
      expect.objectContaining({ event: 'crash-detection.machine-level-death' }),
    );
    expect(bootInvite(armed).crashedAt).toBe(new Date(lastAliveMs).toISOString());
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('a reboot beside an aged-out dump reports the death the heartbeat dated, not the dump', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    seedMinidump(rig, 'completed/ancient.dmp', new Date(rig.nowMs()));
    rig.advance(STALE_CRASH_AFTER_MS + 60 * 60_000);
    const lastAliveMs = rig.nowMs();
    seedSentinel(rig, lastAliveMs, 'boot-epoch-a');
    rig.advance(60_000);
    rig.setBootSessionUuid('boot-epoch-b');

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).crashedAt).toBe(new Date(lastAliveMs).toISOString());
    expect(bootInvite(armed).eventId).toBe(`boot:${String(lastAliveMs)}`);
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
  });

  test('a future-dated heartbeat cannot outrank a fresh dump across a reboot', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    const dumpAt = new Date(rig.nowMs());
    seedMinidump(rig, 'completed/fresh.dmp', dumpAt);
    seedSentinel(rig, rig.nowMs() + 3 * 60 * 60_000, 'boot-epoch-a');
    rig.advance(60_000);
    rig.setBootSessionUuid('boot-epoch-b');

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(false);
    expect(bootInvite(armed).eventId).toBe(`boot:dump:${String(dumpAt.getTime())}`);
    expect(bootInvite(armed).crashedAt).toBe(dumpAt.toISOString());
  });

  test('a dirty shutdown is never dated by a dump it says did not explain the death', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    seedMinidump(rig, 'completed/older.dmp', new Date(rig.nowMs()));
    rig.advance(6 * 24 * 60 * 60_000);
    seedSentinel(rig, rig.nowMs() + 3 * 60 * 60_000);
    rig.advance(60_000);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
    expect(bootInvite(armed).crashedAt).toBeUndefined();
  });

  test('a reboot beside a future-dated heartbeat and no dump reports an undatable death', () => {
    const rig = makeRig();
    seedSentinel(rig, rig.nowMs() + 3 * 60 * 60_000, 'boot-epoch-a');
    rig.advance(60_000);
    rig.setBootSessionUuid('boot-epoch-b');

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    const breadcrumb = rig.infos.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb).toMatchObject({
      reason: 'system-reboot',
      class: 'external',
      machineCause: 'system-reboot',
      deathAt: null,
      deathAtSource: null,
      deathAgeMs: null,
    });
    expect(breadcrumb?.lastAliveAt).toEqual(expect.any(String));
    expect(breadcrumb?.sentinelAgeMs).toBeLessThan(0);
  });

  test('an install in flight is named on the prompt when the heartbeat outlived the dump', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    seedMinidump(rig, 'completed/earlier.dmp', new Date(rig.nowMs()));
    rig.advance(60 * 60_000);
    const lastAliveMs = rig.nowMs();
    seedSentinel(rig, lastAliveMs);
    wireRealUpdater(rig, committedInstallOf('0.66.2', lastAliveMs - 5 * 60_000));
    rig.advance(60_000);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
    expect(bootInvite(armed).context.newMinidumps).toBe(1);
    expect(rig.infos).toContainEqual(
      expect.objectContaining({
        event: 'crash-detection.boot',
        dirtyShutdown: true,
        attemptedInstall: '0.66.2',
      }),
    );
  });

  test('a sentinel with no last-alive stamp is never stale — pre-0.35 sentinels are exempt', () => {
    const rig = makeRig();
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(
      rig.deps.sentinelPath,
      JSON.stringify({
        bootId: String(rig.nowMs()),
        startedAt: new Date(rig.nowMs()).toISOString(),
      }),
    );
    rig.advance(4 * STALE_CRASH_AFTER_MS);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
    expect(bootInvite(armed).crashedAt).toBeUndefined();
  });

  test('a sentinel inside the bound prompts as it always has, dated by its last heartbeat', () => {
    const rig = makeRig();
    const lastAliveMs = rig.nowMs();
    seedSentinel(rig, lastAliveMs);
    rig.advance(STALE_CRASH_AFTER_MS / 2);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
    expect(bootInvite(armed).crashedAt).toBe(new Date(lastAliveMs).toISOString());
  });

  test('an expired invitation is re-offered on the next launch, not retired for good', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    rig.setRendererAvailable(false);
    const dumpAt = new Date(rig.nowMs());
    seedMinidump(rig, 'completed/fresh.dmp', dumpAt);

    const expiring = createCrashDetection(rig.deps);
    const firstArmed = expiring.detectBootCrash();
    expect(firstArmed).not.toBeNull();
    rig.advance(INVITE_EXPIRE_AFTER_MS);
    rig.setRendererAvailable(true);
    expiring.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);
    expiring.markCleanQuit();

    const relaunched = createCrashDetection(rig.deps);
    const rearmed = relaunched.detectBootCrash();
    expect(bootInvite(rearmed).eventId).toBe(firstArmed?.eventId);
    relaunched.notifyRendererReady();
    expect(rig.emitted).toHaveLength(1);
    expect(bootInvite(rig.emitted[0] ?? null).crashedAt).toBe(dumpAt.toISOString());
  });

  test('the invitation carries when the crash happened, not only its boot id', () => {
    const rig = makeRig();
    const prior = createCrashDetection(rig.deps);
    prior.detectBootCrash();
    prior.markCleanQuit();
    rig.advance(10 * 60_000);
    const dumpAt = new Date(rig.nowMs());
    seedMinidump(rig, 'completed/fresh.dmp', dumpAt);

    const armed = createCrashDetection(rig.deps).detectBootCrash();
    expect(bootInvite(armed).crashedAt).toBe(dumpAt.toISOString());
  });
});

describe('whether the previous session died or hung', () => {
  function captureLines(rig: Rig): Array<Record<string, unknown>> {
    const lines: Array<Record<string, unknown>> = [];
    rig.deps.logger = {
      error: () => {},
      info: (payload: Record<string, unknown>) => {
        lines.push(payload);
      },
      warn: (payload: Record<string, unknown>) => {
        lines.push(payload);
        rig.warnings.push(payload);
      },
    };
    return lines;
  }

  function witnessFor(
    rig: Rig,
    blockedForMs: number,
    bootId = readSentinel(rig).bootId ?? '',
    writtenAtMs = rig.nowMs(),
  ) {
    rig.setWatchdogRead({
      kind: 'record',
      record: {
        schemaVersion: 1,
        bootId,
        writtenAt: new Date(writtenAtMs).toISOString(),
        tickMs: 5_000,
        blockedForMs,
        mainTicksObserved: 4,
      },
    });
  }

  function bootBreadcrumb(lines: Array<Record<string, unknown>>) {
    const line = lines.find((l) => l.event === 'crash-detection.boot');
    expect(line).toBeDefined();
    return line as Record<string, unknown>;
  }

  function stallFor(
    rig: Rig,
    outcome: 'pending' | 'captured',
    stalledBeforeWitnessMs: number,
    bootId = readSentinel(rig).bootId ?? '',
  ): StallSnapshot {
    const stallStartedAtMs = rig.nowMs() - stalledBeforeWitnessMs;
    const request = {
      schemaVersion: 1 as const,
      bootId,
      stallStartedAt: new Date(stallStartedAtMs).toISOString(),
      requestedAt: new Date(stallStartedAtMs + 15_000).toISOString(),
      blockedForMsAtRequest: 15_000,
    };
    const snapshot: StallSnapshot =
      outcome === 'pending'
        ? { ...request, outcome }
        : {
            ...request,
            outcome,
            capturedAt: new Date(stallStartedAtMs + 15_025).toISOString(),
            pauseLatencyMs: 25,
            frames: [
              { functionName: 'rebuildIndex', url: 'file:///app/index.js', line: 3, column: 9 },
            ],
            framesTruncated: false,
          };
    rig.setStallRead({ kind: 'record', value: snapshot });
    return snapshot;
  }

  test('the previous witness is read before this session starts its own', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    witnessFor(rig, 4_000);
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    expect(bootBreadcrumb(lines).livenessEvidence).toBe('matched');
  });

  test('a witness that fell behind the last heartbeat cannot speak to the death', () => {
    const rig = makeRig();
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    rig.advance(5 * 60_000);
    dying.noteAlive();
    const lastAliveMs = Date.parse(readSentinel(rig).lastAliveAt ?? '');
    witnessFor(rig, 4_000, undefined, lastAliveMs - 60_000);
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = bootBreadcrumb(lines);
    expect(breadcrumb.livenessVerdict).toBeNull();
    expect(breadcrumb.livenessEvidence).toBe('stale-witness');
  });

  test('a witness that outlived a silent main thread reports a hang and its span', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    witnessFor(rig, 14_320_118);
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = bootBreadcrumb(lines);
    expect(breadcrumb.livenessVerdict).toBe('blocked');
    expect(breadcrumb.mainThreadBlockedForMs).toBe(14_320_118);
    expect(breadcrumb.mainThreadStallThresholdMs).toBe(15_000);
    expect(breadcrumb.livenessEvidence).toBe('matched');
    expect(breadcrumb.livenessWitnessAt).toBeTruthy();
  });

  test('a witness below the stall threshold reports died', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    witnessFor(rig, 4_000);
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = bootBreadcrumb(lines);
    expect(breadcrumb.livenessVerdict).toBe('died');
    expect(breadcrumb.mainThreadBlockedForMs).toBe(4_000);
    expect(breadcrumb.mainThreadStallThresholdMs).toBe(15_000);
    expect(breadcrumb.livenessEvidence).toBe('matched');
  });

  test('no witness file spells the verdict out as unknown', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = bootBreadcrumb(lines);
    expect(breadcrumb.livenessVerdict).toBeNull();
    expect(breadcrumb.mainThreadBlockedForMs).toBeNull();
    expect(breadcrumb.livenessWitnessAt).toBeNull();
    expect(breadcrumb.livenessEvidence).toBe('absent');
  });

  test('a witness left by an older session is not evidence about this death', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    witnessFor(rig, 14_320_118, 'a-much-older-boot');
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = bootBreadcrumb(lines);
    expect(breadcrumb.livenessVerdict).toBeNull();
    expect(breadcrumb.mainThreadBlockedForMs).toBeNull();
    expect(breadcrumb.livenessEvidence).toBe('boot-mismatch');
  });

  test('a suppressed machine-level death still carries the verdict', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteOsShutdown();
    witnessFor(rig, 90_000);
    stallFor(rig, 'captured', 90_000);
    const lines = captureLines(rig);

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();

    const breadcrumb = lines.find((l) => l.event === 'crash-detection.machine-level-death');
    expect(breadcrumb?.livenessVerdict).toBe('blocked');
    expect(breadcrumb?.mainThreadBlockedForMs).toBe(90_000);
    expect(breadcrumb?.livenessEvidence).toBe('matched');
    expect(breadcrumb?.mainThreadStall).toMatchObject({ outcome: 'captured', episode: 'final' });
    expect(breadcrumb?.mainExitEvidence).toBe('absent');
  });

  test('a stall snapshot of the freeze the witness saw last rides the boot line as the final episode', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    witnessFor(rig, 36_000);
    const snapshot = stallFor(rig, 'captured', 36_000);
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = bootBreadcrumb(lines);
    expect(breadcrumb.mainThreadStallEvidence).toBe('matched');
    expect(breadcrumb.mainThreadStall).toStrictEqual({
      outcome: 'captured',
      episode: 'final',
      stallStartedAt: snapshot.stallStartedAt,
      requestedAt: snapshot.requestedAt,
      blockedForMsAtRequest: 15_000,
      capturedAt: snapshot.outcome === 'captured' ? snapshot.capturedAt : null,
      pauseLatencyMs: 25,
      frames: [{ functionName: 'rebuildIndex', url: 'file:///app/index.js', line: 3, column: 9 }],
      framesTruncated: false,
      error: null,
    });
  });

  test('a stall the session recovered from before dying is an earlier episode', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    witnessFor(rig, 4_000);
    stallFor(rig, 'captured', 600_000);
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = bootBreadcrumb(lines);
    expect(breadcrumb.livenessVerdict).toBe('died');
    expect(breadcrumb.mainThreadStall).toMatchObject({ outcome: 'captured', episode: 'earlier' });
  });

  test('a freeze whose pause never landed boots as a pending stall', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    witnessFor(rig, 36_000);
    stallFor(rig, 'pending', 36_000);
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    expect(bootBreadcrumb(lines).mainThreadStall).toMatchObject({
      outcome: 'pending',
      episode: 'final',
      pauseLatencyMs: null,
      frames: null,
    });
  });

  test('no stall snapshot spells the stall out as null with its evidence', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const lines = captureLines(rig);

    createCrashDetection(rig.deps).detectBootCrash();

    const breadcrumb = bootBreadcrumb(lines);
    expect(breadcrumb).toHaveProperty('mainThreadStall');
    expect(breadcrumb.mainThreadStall).toBeNull();
    expect(breadcrumb.mainThreadStallEvidence).toBe('absent');
  });

  test('a stall snapshot from another session or a torn one is not evidence', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    stallFor(rig, 'captured', 36_000, 'a-much-older-boot');
    const mismatched = captureLines(rig);
    createCrashDetection(rig.deps).detectBootCrash();

    rig.setStallRead({ kind: 'unreadable' });
    const torn = captureLines(rig);
    createCrashDetection(rig.deps).detectBootCrash();

    expect(bootBreadcrumb(mismatched).mainThreadStall).toBeNull();
    expect(bootBreadcrumb(mismatched).mainThreadStallEvidence).toBe('boot-mismatch');
    expect(bootBreadcrumb(torn).mainThreadStall).toBeNull();
    expect(bootBreadcrumb(torn).mainThreadStallEvidence).toBe('unreadable');
  });

  test('the witness for this session starts under the bootId this boot armed', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    expect(rig.watchdogStarts).toEqual([readSentinel(rig).bootId]);
  });

  test('a clean quit stops the witness before the sentinel goes', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();
    expect(rig.watchdogStops()).toBe(0);

    detection.markCleanQuit();

    expect(rig.watchdogStops()).toBe(1);
  });

  test('detecting twice retires the first witness rather than leaving two running', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();
    detection.detectBootCrash();

    expect(rig.watchdogStarts).toHaveLength(2);
    expect(rig.watchdogStops()).toBe(1);
  });
});

describe('how the previous main process exited', () => {
  function bootLine(rig: Rig): Record<string, unknown> | undefined {
    return rig.infos.filter((line) => line.event === 'crash-detection.boot').at(-1);
  }

  function exitRecord(overrides: Partial<Record<keyof MainExitRecord, unknown>> = {}): string {
    return JSON.stringify({
      schemaVersion: 1,
      bootId: 'boot-1',
      exitedAt: '2026-07-10T00:00:00.000Z',
      exitCode: 7,
      ...overrides,
    });
  }

  test('an exit the quit path never marked clean is recorded for the next boot', () => {
    const rig = makeRig();
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    const bootId = readSentinel(rig).bootId;

    dying.noteProcessExit(7);

    const written = parseMainExitRecord(readFileSync(rig.deps.mainExitPath, 'utf8'));
    expect(written).toMatchObject({ schemaVersion: 1, bootId, exitCode: 7 });

    createCrashDetection(rig.deps).detectBootCrash();

    expect(bootLine(rig)?.mainExit).toStrictEqual({
      exitCode: 7,
      exitedAt: written?.exitedAt,
    });
    expect(bootLine(rig)?.mainExitEvidence).toBe('matched');
  });

  test('an exit record cannot be attributed when the previous session left no readable sentinel', () => {
    const rig = makeRig();
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    dying.noteProcessExit(7);
    writeFileSync(rig.deps.sentinelPath, 'torn-write-not-json');

    createCrashDetection(rig.deps).detectBootCrash();

    expect(bootLine(rig)?.mainExit).toBeNull();
    expect(bootLine(rig)?.mainExitEvidence).toBe('no-previous-boot');
  });

  test('a clean quit leaves no exit record', () => {
    const rig = makeRig();
    const quitting = createCrashDetection(rig.deps);
    quitting.detectBootCrash();

    quitting.markCleanQuit();
    quitting.noteProcessExit(0);

    expect(existsSync(rig.deps.mainExitPath)).toBe(false);
  });

  test('an exit before this session armed its sentinel records nothing', () => {
    const rig = makeRig();

    createCrashDetection(rig.deps).noteProcessExit(1);

    expect(existsSync(rig.deps.mainExitPath)).toBe(false);
  });

  test('a session killed without running its exit handler boots with the exit absent', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    createCrashDetection(rig.deps).detectBootCrash();

    expect(bootLine(rig)).toHaveProperty('mainExit');
    expect(bootLine(rig)?.mainExit).toBeNull();
    expect(bootLine(rig)?.mainExitEvidence).toBe('absent');
  });

  test('an exit record left by an older session is not evidence about this death', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.noteProcessExit(9);
    createCrashDetection(rig.deps).detectBootCrash();
    expect(bootLine(rig)?.mainExitEvidence).toBe('matched');

    createCrashDetection(rig.deps).detectBootCrash();

    expect(bootLine(rig)?.mainExit).toBeNull();
    expect(bootLine(rig)?.mainExitEvidence).toBe('boot-mismatch');
  });

  test('a torn exit record reads as unreadable and warns', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    writeFileSync(rig.deps.mainExitPath, '{"schemaVersion":1,"bootId":');

    createCrashDetection(rig.deps).detectBootCrash();

    expect(bootLine(rig)?.mainExit).toBeNull();
    expect(bootLine(rig)?.mainExitEvidence).toBe('unreadable');
    expect(rig.warnings.map((w) => w.event)).toContain('crash-detection.main-exit-read-failed');
  });

  test('an exit record that cannot be written warns and does not throw', () => {
    const rig = makeRig();
    const blocker = join(rig.dir, 'not-a-directory');
    writeFileSync(blocker, '');
    rig.deps.mainExitPath = join(blocker, 'bug-report-main-exit.json');
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();

    expect(() => detection.noteProcessExit(3)).not.toThrow();
    expect(
      rig.warnings.filter((w) => w.event === 'crash-detection.main-exit-write-failed'),
    ).toEqual([expect.objectContaining({ exitCode: 3 })]);
  });

  test('a logger torn down before exit cannot make the exit handler throw', () => {
    const rig = makeRig();
    const blocker = join(rig.dir, 'not-a-directory');
    writeFileSync(blocker, '');
    rig.deps.mainExitPath = join(blocker, 'bug-report-main-exit.json');
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();
    rig.deps.logger.warn = () => {
      throw new Error('logger stream already closed');
    };

    expect(() => detection.noteProcessExit(3)).not.toThrow();
  });

  test('parseMainExitRecord round-trips a written record', () => {
    expect(parseMainExitRecord(`${exitRecord()}\n`)).toStrictEqual({
      schemaVersion: 1,
      bootId: 'boot-1',
      exitedAt: '2026-07-10T00:00:00.000Z',
      exitCode: 7,
    });
    expect(parseMainExitRecord(exitRecord({ exitCode: -1 }))?.exitCode).toBe(-1);
  });

  test('parseMainExitRecord rejects every malformed field', () => {
    for (const bad of [
      { schemaVersion: 2 },
      { schemaVersion: undefined },
      { bootId: '' },
      { bootId: 5 },
      { exitedAt: 'yesterday' },
      { exitedAt: undefined },
      { exitCode: 1.5 },
      { exitCode: '0' },
      { exitCode: null },
    ]) {
      expect(parseMainExitRecord(exitRecord(bad)), JSON.stringify(bad)).toBeNull();
    }
    expect(parseMainExitRecord('null')).toBeNull();
    expect(parseMainExitRecord('[]')).toBeNull();
    expect(parseMainExitRecord('{"schemaVersion":1')).toBeNull();
  });
});

describe('the dump a report invitation is bound to', () => {
  function afterCleanQuit(rig: Rig): void {
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
  }

  function overwriteKeepingStamp(path: string, bytes: Buffer): void {
    const { mtime } = statSync(path);
    writeFileSync(path, bytes);
    utimesSync(path, mtime, mtime);
  }

  test('a boot invitation binds the dump that armed it, not one written after detection', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const armingPath = seedMinidump(rig, 'pending/first-crash.dmp', rig.tick());

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    seedMinidump(rig, 'pending/second-crash.dmp', rig.tick());

    expect(session.newestMinidumpForReport().path).not.toBe(armingPath);
    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'bound',
      path: armingPath,
    });
  });

  test('a dirty shutdown binds no dump its session outlived', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    seedMinidump(rig, 'pending/recovered-renderer.dmp', rig.tick());
    sessionA.noteAlive();

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());

    expect(armed.context.dirtyShutdown).toBe(true);
    expect(armed.context.newMinidumps).toBe(1);
    expect(armed.minidumpAvailable).toBe(false);
    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({ status: 'none-bound' });
    expect(rig.infos.find((line) => line.event === 'crash-detection.boot')).toMatchObject({
      boundDump: null,
      boundDumpReason: 'none-after-last-alive',
    });
  });

  test('a dirty shutdown binds the dump written after its session was last alive', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    seedMinidump(rig, 'pending/recovered-renderer.dmp', rig.tick());
    sessionA.noteAlive();
    const deathPath = seedMinidump(rig, 'pending/death.dmp', rig.tick());

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());

    expect(armed.context.dirtyShutdown).toBe(true);
    expect(armed.minidumpAvailable).toBe(true);
    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'bound',
      path: deathPath,
    });
    expect(rig.infos.find((line) => line.event === 'crash-detection.boot')).toMatchObject({
      boundDump: 'death.dmp',
      boundDumpReason: 'written-after-last-alive',
    });
  });

  test('a dirty shutdown with no readable heartbeat binds no dump, even one of ours', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    writeFileSync(rig.deps.sentinelPath, '{"bootId":"17');
    seedMinidump(rig, 'pending/unattributed.dmp', rig.tick());

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());

    expect(armed.context.dirtyShutdown).toBe(true);
    expect(armed.context.newMinidumps).toBe(1);
    expect(armed.minidumpAvailable).toBe(false);
    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({ status: 'none-bound' });
  });

  test.each([
    { unknownDir: 'completed', ownedDir: 'pending' },
    { unknownDir: 'pending', ownedDir: 'completed' },
  ])(
    'a dump of ours that shares the event time with an unidentifiable one is offered whatever the folder order (unidentifiable one in $unknownDir)',
    ({ unknownDir, ownedDir }) => {
      const rig = makeRig();
      afterCleanQuit(rig);
      const crashAt = rig.tick();
      seedMinidump(rig, `${unknownDir}/unidentifiable.dmp`, crashAt, UNPARSEABLE_DUMP);
      const ownedPath = seedMinidump(rig, `${ownedDir}/ours.dmp`, crashAt);

      const session = createCrashDetection(rig.deps);
      const armed = bootInvite(session.detectBootCrash());

      expect(armed.eventId).toBe(`boot:dump:${crashAt.getTime()}`);
      expect(armed.minidumpAvailable).toBe(true);
      expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
        status: 'bound',
        path: ownedPath,
      });
    },
  );

  test('a dump of ours retired for a declined death is not offered for an unidentifiable dump at the same time', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    const crashAt = new Date(rig.nowMs() + 5_000);
    seedMinidump(rig, 'completed/gpu.dmp', crashAt, rig.ownDumpWithProcessType('gpu-process'));
    seedMinidump(rig, 'pending/unidentifiable.dmp', crashAt, UNPARSEABLE_DUMP);
    sessionA.markCleanQuit();

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());

    expect(armed.eventId).toBe(`boot:dump:${crashAt.getTime()}`);
    expect(armed.minidumpAvailable).toBe(false);
    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({ status: 'none-bound' });
  });

  test('Crashpad moving the bound dump between its database folders keeps the binding', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const at = rig.tick();
    const pendingPath = seedMinidump(rig, 'pending/moved.dmp', at);

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    const completedPath = seedMinidump(rig, 'completed/moved.dmp', at);
    rmSync(pendingPath);

    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'bound',
      path: completedPath,
    });
  });

  test('a bound dump Crashpad rotated away is reported missing, never substituted', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const armingPath = seedMinidump(rig, 'pending/rotated.dmp', rig.tick());

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    seedMinidump(rig, 'pending/later.dmp', rig.tick());
    rmSync(armingPath);

    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'omitted',
      reason: 'bound-dump-missing',
    });
  });

  test('a bound dump whose bytes changed size is reported changed', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const armingPath = seedMinidump(rig, 'pending/rewritten.dmp', rig.tick());

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    overwriteKeepingStamp(armingPath, Buffer.concat([rig.ownDump, Buffer.from([0])]));

    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'omitted',
      reason: 'bound-dump-changed',
    });
  });

  test('two files answering to the bound dump are reported ambiguous', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const at = rig.tick();
    seedMinidump(rig, 'pending/twin.dmp', at);

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    seedMinidump(rig, 'completed/twin.dmp', at);

    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'omitted',
      reason: 'bound-dump-ambiguous',
    });
  });

  test('a bound dump that now names another application is re-checked and refused as not ours', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const armingPath = seedMinidump(rig, 'pending/claimed.dmp', rig.tick());

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    expect(rig.ownSizedForeignDump.length).toBe(rig.ownDump.length);
    overwriteKeepingStamp(armingPath, rig.ownSizedForeignDump);

    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'omitted',
      reason: 'bound-dump-not-owned',
    });
  });

  test('a bound dump that can no longer be read is reported unreadable, not as foreign', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const armingPath = seedMinidump(rig, 'pending/torn.dmp', rig.tick());

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    overwriteKeepingStamp(armingPath, Buffer.alloc(rig.ownDump.length, 0x41));

    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'omitted',
      reason: 'bound-dump-unreadable',
    });
  });

  test('a bound dump that now reads as a snapshot is re-checked and refused', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const armingPath = seedMinidump(rig, 'pending/crashed.dmp', rig.tick(), rig.ownDumpCrashed);

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    expect(rig.ownDumpSimulated.length).toBe(rig.ownDumpCrashed.length);
    overwriteKeepingStamp(armingPath, rig.ownDumpSimulated);

    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'omitted',
      reason: 'bound-dump-non-crash',
    });
  });

  test('a dirty shutdown with no dump binds none, even once a dump appears', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    const session = createCrashDetection(rig.deps);
    const armed = bootInvite(session.detectBootCrash());
    expect(armed.minidumpAvailable).toBe(false);
    seedMinidump(rig, 'pending/after-recovery.dmp', rig.tick());

    expect(session.newestMinidumpForReport().path).not.toBeNull();
    expect(session.minidumpForCrashEvent(armed.eventId)).toEqual({ status: 'none-bound' });
  });

  test('an event this process never armed is unbound, whatever is on disk', () => {
    const rig = makeRig();
    afterCleanQuit(rig);
    const session = createCrashDetection(rig.deps);
    expect(session.detectBootCrash()).toBeNull();
    seedMinidump(rig, 'pending/unrelated.dmp', rig.tick());

    expect(session.minidumpForCrashEvent('boot:dump:1')).toEqual({
      status: 'omitted',
      reason: 'invitation-unbound',
    });
  });

  test('a renderer crash binds the dump on disk when it died; a later crash stays silent and unbound', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    const firstPath = seedMinidump(rig, 'completed/renderer-a.dmp', rig.tick());
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const first = rig.emitted[0];
    if (first === undefined) throw new Error('expected a renderer invitation');

    seedMinidump(rig, 'completed/renderer-b.dmp', rig.tick());
    detection.handleRenderProcessGone({ reason: 'crashed' });

    expect(rig.emitted).toHaveLength(1);
    expect(detection.minidumpForCrashEvent(first.eventId)).toEqual({
      status: 'bound',
      path: firstPath,
    });
  });

  test('a child-process crash binds its own dump on disk, past a newer foreign dump and a later crash', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    const ownPath = seedMinidump(rig, 'completed/utility.dmp', rig.tick());
    seedMinidump(rig, 'completed/foreign.dmp', rig.tick(), FOREIGN_DUMP);
    detection.handleChildProcessGone({ type: 'Utility', reason: 'crashed' });
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a child-process invitation');
    expect(invite.kind).toBe('child-process-gone');

    const laterPath = seedMinidump(rig, 'completed/later.dmp', rig.tick());

    expect(detection.newestMinidumpForReport().path).toBe(laterPath);
    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({
      status: 'bound',
      path: ownPath,
    });
  });

  function sessionOnStoppedClock(rig: Rig) {
    rig.deps.now = () => new Date(rig.nowMs());
    const detection = createCrashDetection(rig.deps);
    rig.advance(60_000);
    return detection;
  }

  function deathLine(rig: Rig, eventId: string): Record<string, unknown> | undefined {
    return rig.warnings.find((line) => line.eventId === eventId);
  }

  test('a renderer dump that lands after the death is offered and bound to that death', () => {
    const rig = makeRig();
    const detection = sessionOnStoppedClock(rig);
    rig.setRendererAvailable(false);
    const diedAtMs = rig.nowMs();
    detection.handleRenderProcessGone({ reason: 'crashed' });
    rig.advance(2_000);
    const dumpPath = seedMinidump(
      rig,
      'pending/renderer.dmp',
      new Date(diedAtMs + 2_000),
      rig.ownDumpWithProcessType('renderer'),
    );
    rig.advance(3_000);

    rig.setRendererAvailable(true);
    detection.notifyRendererReady();
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');
    expect(invite.eventId).toBe(`crash:render:${diedAtMs}:0`);
    expect(deathLine(rig, invite.eventId)?.deathWindowOutcome).toBe('no-dump-near-death');
    expect(
      rig.infos.find(
        (line) => line.event === 'crash-detection.invitation-dump-availability-changed',
      ),
    ).toMatchObject({ eventId: invite.eventId, minidumpAvailable: true });
    expect(
      rig.infos.find((line) => line.event === 'crash-detection.invitation-dump-bound'),
    ).toMatchObject({ eventId: invite.eventId, deathWindowDump: 'renderer.dmp' });
    expect(rig.infos.some((line) => line.event === 'crash-detection.invitation-dump-rebound')).toBe(
      false,
    );

    expect(invite.minidumpAvailable).toBe(true);
    rig.advance(60_000);
    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({
      status: 'bound',
      path: dumpPath,
    });
    expect(
      rig.infos.find((line) => line.event === 'crash-detection.invitation-dump-settled'),
    ).toMatchObject({ eventId: invite.eventId, settledDump: 'renderer.dmp', settledFrom: 'scan' });
  });

  test('a dump Crashpad was still writing when the renderer died binds in its finished form', () => {
    const rig = makeRig();
    const detection = sessionOnStoppedClock(rig);
    const diedAtMs = rig.nowMs();
    const writingPath = seedMinidump(rig, 'new/renderer.dmp', new Date(diedAtMs - 1_000));
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');
    expect(invite.eventId).toBe(`crash:render:${diedAtMs}:0`);
    expect(invite.minidumpAvailable).toBe(true);

    expect(rig.ownDumpCrashed.length).not.toBe(rig.ownDump.length);
    rig.advance(1_000);
    rmSync(writingPath);
    const finishedPath = seedMinidump(
      rig,
      'pending/renderer.dmp',
      new Date(diedAtMs + 1_000),
      rig.ownDumpCrashed,
    );
    rig.advance(60_000);

    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({
      status: 'bound',
      path: finishedPath,
    });
  });

  test('the death log names the dump the death-window scan bound, and no path', () => {
    const rig = makeRig();
    const detection = sessionOnStoppedClock(rig);
    seedMinidump(rig, 'completed/foreign.dmp', new Date(rig.nowMs() - 500), FOREIGN_DUMP);
    seedMinidump(rig, 'completed/renderer.dmp', new Date(rig.nowMs() - 1_000));
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');

    const line = deathLine(rig, invite.eventId);
    expect(line).toMatchObject({
      event: 'crash-detection.render-process-gone',
      deathWindowOutcome: 'bound',
      deathWindowDump: 'renderer.dmp',
      deathWindowDumpCount: 2,
      deathWindowForeignSkipped: 1,
      deathWindowAcknowledgedSkipped: 0,
    });
    expect(JSON.stringify(line)).not.toContain(rig.dir);
  });

  test('a crash after the user dismissed the last one never binds the dismissed dump', () => {
    const rig = makeRig();
    const detection = sessionOnStoppedClock(rig);
    seedMinidump(rig, 'completed/first.dmp', new Date(rig.nowMs() - 1_000));
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const first = rig.emitted[0];
    if (first === undefined) throw new Error('expected the first renderer invitation');
    expect(first.minidumpAvailable).toBe(true);
    rig.advance(5_000);
    detection.ack(first.eventId);
    rig.advance(5_000);

    const secondDiedAtMs = rig.nowMs();
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const second = rig.emitted[1];
    if (second === undefined) throw new Error('expected the second renderer invitation');

    expect(second.minidumpAvailable).toBe(false);
    expect(deathLine(rig, second.eventId)).toMatchObject({
      deathWindowOutcome: 'none-attachable',
      deathWindowDump: null,
      deathWindowAcknowledgedSkipped: 1,
    });
    rig.advance(15_000);
    const ownPath = seedMinidump(rig, 'completed/second.dmp', new Date(secondDiedAtMs + 15_000));
    rig.advance(60_000);
    expect(detection.minidumpForCrashEvent(second.eventId)).toEqual({
      status: 'bound',
      path: ownPath,
    });
  });

  test('once the death window has closed, a vanished bound dump is reported missing, not replaced', () => {
    const rig = makeRig();
    const detection = sessionOnStoppedClock(rig);
    const diedAtMs = rig.nowMs();
    const boundPath = seedMinidump(rig, 'completed/bound.dmp', new Date(diedAtMs - 1_000));
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');
    expect(invite.minidumpAvailable).toBe(true);

    rig.advance(60_000);
    rmSync(boundPath);
    seedMinidump(rig, 'completed/other.dmp', new Date(diedAtMs + 5_000));

    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({
      status: 'omitted',
      reason: 'bound-dump-missing',
    });
    expect(
      rig.infos.find((line) => line.event === 'crash-detection.invitation-dump-settled'),
    ).toMatchObject({
      eventId: invite.eventId,
      settledDump: 'bound.dmp',
      settledFrom: 'held-missing',
      heldDumpVanished: true,
    });
  });

  test('a held dump the settling scan now skips settles as held, and staging says why it is left out', () => {
    const rig = makeRig();
    const detection = sessionOnStoppedClock(rig);
    const diedAtMs = rig.nowMs();
    const boundPath = seedMinidump(rig, 'completed/bound.dmp', new Date(diedAtMs - 1_000));
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');
    expect(invite.minidumpAvailable).toBe(true);

    rig.advance(2_000);
    expect(UNPARSEABLE_DUMP.length).not.toBe(rig.ownDump.length);
    seedMinidump(rig, 'completed/bound.dmp', new Date(diedAtMs + 2_000), UNPARSEABLE_DUMP);
    expect(statSync(boundPath).size).toBe(UNPARSEABLE_DUMP.length);
    rig.advance(60_000);

    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({
      status: 'omitted',
      reason: 'bound-dump-unreadable',
    });
    expect(
      rig.infos.find((line) => line.event === 'crash-detection.invitation-dump-settled'),
    ).toMatchObject({
      eventId: invite.eventId,
      settledDump: 'bound.dmp',
      settledFrom: 'held',
      heldDumpVanished: false,
      deathWindowOutcome: 'none-attachable',
      deathWindowUnreadableSkipped: 1,
    });
  });

  function heldOlderDumpThenOwnDump(rig: Rig) {
    const detection = sessionOnStoppedClock(rig);
    const diedAtMs = rig.nowMs();
    seedMinidump(rig, 'completed/older.dmp', new Date(diedAtMs - 20_000));
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');
    expect(invite.minidumpAvailable).toBe(true);
    rig.advance(1_000);
    const ownPath = seedMinidump(rig, 'completed/own.dmp', new Date(diedAtMs + 1_000));
    return { detection, invite, ownPath };
  }

  test('a closer dump of the death replaces an older held dump on a read inside the window', () => {
    const rig = makeRig();
    const { detection, invite, ownPath } = heldOlderDumpThenOwnDump(rig);

    rig.advance(1_000);
    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({
      status: 'bound',
      path: ownPath,
    });
    expect(
      rig.infos.find((line) => line.event === 'crash-detection.invitation-dump-rebound'),
    ).toMatchObject({
      eventId: invite.eventId,
      previousDump: 'older.dmp',
      deathWindowDump: 'own.dmp',
    });
    rig.advance(60_000);
    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({
      status: 'bound',
      path: ownPath,
    });
  });

  test('a held binding first read after the window settles by the same rule as one read inside it', () => {
    const rig = makeRig();
    const { detection, invite, ownPath } = heldOlderDumpThenOwnDump(rig);

    rig.advance(60_000);
    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({
      status: 'bound',
      path: ownPath,
    });
  });

  test('a binding that settles with no dump records why nothing near the death qualified', () => {
    const rig = makeRig();
    const detection = sessionOnStoppedClock(rig);
    const diedAtMs = rig.nowMs();
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');
    rig.advance(2_000);
    seedMinidump(rig, 'completed/torn.dmp', new Date(diedAtMs + 2_000), UNPARSEABLE_DUMP);
    rig.advance(60_000);

    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({ status: 'none-bound' });
    expect(
      rig.infos.find((line) => line.event === 'crash-detection.invitation-dump-settled'),
    ).toMatchObject({
      eventId: invite.eventId,
      settledDump: null,
      settledFrom: 'none',
      heldDumpVanished: false,
      deathWindowOutcome: 'none-attachable',
      deathWindowDumpCount: 1,
      deathWindowUnreadableSkipped: 1,
    });
  });

  test('an owned crash dump just outside 30 s of the death is never bound to it', () => {
    const rig = makeRig();
    const detection = sessionOnStoppedClock(rig);
    seedMinidump(rig, 'completed/earlier.dmp', new Date(rig.nowMs() - 30_001));
    detection.handleRenderProcessGone({ reason: 'crashed' });
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');

    expect(invite.minidumpAvailable).toBe(false);
    expect(deathLine(rig, invite.eventId)?.deathWindowOutcome).toBe('no-dump-near-death');
    rig.advance(60_000);
    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({ status: 'none-bound' });

    const edgeRig = makeRig();
    const edge = sessionOnStoppedClock(edgeRig);
    const edgePath = seedMinidump(
      edgeRig,
      'completed/edge.dmp',
      new Date(edgeRig.nowMs() - 30_000),
    );
    edge.handleRenderProcessGone({ reason: 'crashed' });
    const edgeInvite = edgeRig.emitted[0];
    if (edgeInvite === undefined) throw new Error('expected a renderer invitation');
    expect(edgeInvite.minidumpAvailable).toBe(true);
    edgeRig.advance(60_000);
    expect(edge.minidumpForCrashEvent(edgeInvite.eventId)).toEqual({
      status: 'bound',
      path: edgePath,
    });
  });

  test('a declined GPU death leaves a dump that is never bound to a later renderer invitation', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    detection.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    expect(rig.emitted).toHaveLength(0);
    seedMinidump(
      rig,
      'completed/gpu.dmp',
      new Date(rig.nowMs()),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    rig.setRendererAvailable(false);
    detection.handleRenderProcessGone({ reason: 'crashed' });

    rig.setRendererAvailable(true);
    detection.notifyRendererReady();
    const invite = rig.emitted[0];
    if (invite === undefined) throw new Error('expected a renderer invitation');
    rig.advance(60_000);

    expect(invite.minidumpAvailable).toBe(false);
    expect(detection.minidumpForCrashEvent(invite.eventId)).toEqual({ status: 'none-bound' });
  });

  test('a boot invitation prefers the dump that armed it over a newer dump of a declined death', () => {
    const rig = makeRig();
    const sessionA = createCrashDetection(rig.deps);
    expect(sessionA.detectBootCrash()).toBeNull();
    const rendererPath = seedMinidump(
      rig,
      'completed/renderer.dmp',
      rig.tick(),
      rig.ownDumpWithProcessType('renderer'),
    );
    sessionA.handleChildProcessGone({ type: 'GPU', reason: 'crashed' });
    seedMinidump(
      rig,
      'completed/gpu.dmp',
      new Date(rig.nowMs() + 5_000),
      rig.ownDumpWithProcessType('gpu-process'),
    );
    sessionA.markCleanQuit();

    const sessionB = createCrashDetection(rig.deps);
    const armed = bootInvite(sessionB.detectBootCrash());

    expect(armed.minidumpAvailable).toBe(true);
    expect(sessionB.minidumpForCrashEvent(armed.eventId)).toEqual({
      status: 'bound',
      path: rendererPath,
    });
  });
});

describe('machine stops the kernel boot session cannot name', () => {
  function machineDeathLine(rig: Rig): Record<string, unknown> | undefined {
    return rig.infos.find((line) => line.event === 'crash-detection.machine-level-death');
  }

  function windowsRig(): Rig {
    const rig = makeRig();
    rig.deps.platform = 'win32';
    rig.setBootSessionUuid(null);
    return rig;
  }

  test('a machine that booted after the session was last alive never prompts', () => {
    const rig = windowsRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const lastAliveAt = readSentinel(rig).lastAliveAt;

    rig.advance(2 * 60 * 60_000);
    const bootStartedAtMs = rig.nowMs() - 60_000;
    rig.setBootStartedAtMs(bootStartedAtMs);
    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);

    const breadcrumb = machineDeathLine(rig);
    expect(breadcrumb?.reason).toBe('system-reboot');
    expect(breadcrumb?.machineCause).toBe('system-reboot');
    expect(breadcrumb?.lastAliveAt).toBe(lastAliveAt);
    expect(breadcrumb?.currentBootStartedAt).toBe(new Date(bootStartedAtMs).toISOString());
  });

  test('a session that died while the machine kept running still prompts', () => {
    const rig = windowsRig();
    rig.setBootStartedAtMs(rig.nowMs() - 60 * 60_000);
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(2 * 60 * 60_000);
    const armed = createCrashDetection(rig.deps).detectBootCrash();

    expect(bootInvite(armed).context.dirtyShutdown).toBe(true);
    expect(machineDeathLine(rig)).toBeUndefined();
  });

  test('without a boot instant the dirty shutdown still prompts', () => {
    const rig = windowsRig();
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(2 * 60 * 60_000);
    expect(bootInvite(createCrashDetection(rig.deps).detectBootCrash()).context.dirtyShutdown).toBe(
      true,
    );
  });

  test('a matching kernel boot session outranks a boot instant that disagrees', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(2 * 60 * 60_000);
    rig.setBootStartedAtMs(rig.nowMs() - 60_000);
    expect(bootInvite(createCrashDetection(rig.deps).detectBootCrash()).context.dirtyShutdown).toBe(
      true,
    );
  });

  test('a zero-filled sentinel the OS never flushed never prompts', () => {
    const rig = windowsRig();
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(rig.deps.sentinelPath, Buffer.alloc(160));

    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);

    expect(rig.warnings.map((w) => w.event)).toContain('crash-detection.sentinel-parse-failed');
    const breadcrumb = machineDeathLine(rig);
    expect(breadcrumb?.reason).toBe('unflushed-sentinel');
    expect(breadcrumb?.class).toBe('external');
    expect(readSentinel(rig).bootId).toBe(rig.watchdogStarts.at(-1));
  });

  test('a sentinel torn by NUL bytes past its valid prefix never prompts', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const valid = readFileSync(rig.deps.sentinelPath);
    writeFileSync(rig.deps.sentinelPath, Buffer.concat([valid.subarray(0, 40), Buffer.alloc(64)]));

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    expect(machineDeathLine(rig)?.reason).toBe('unflushed-sentinel');
  });

  test('an unparseable sentinel without NUL bytes still prompts, and says what it compared', () => {
    const rig = windowsRig();
    const bootStartedAtMs = rig.nowMs() - 60_000;
    rig.setBootStartedAtMs(bootStartedAtMs);
    mkdirSync(dirname(rig.deps.sentinelPath), { recursive: true });
    writeFileSync(rig.deps.sentinelPath, '{"bootId":"17');

    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(armed.eventId.startsWith('boot:unreadable:')).toBe(true);
    const boot = rig.infos.find((line) => line.event === 'crash-detection.boot');
    expect(boot?.bootSessionsComparable).toBe(false);
    expect(boot?.currentBootStartedAt).toBe(new Date(bootStartedAtMs).toISOString());
    expect(boot?.sentinelUnflushed).toBe(false);
    expect(boot?.lastAliveAt).toBeNull();
  });

  test('a fresh crash dump beside a zero-filled sentinel still prompts from the dump', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    writeFileSync(rig.deps.sentinelPath, Buffer.alloc(160));
    seedMinidump(rig, 'pending/native-crash.dmp', rig.tick());

    const armed = bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(armed.eventId.startsWith('boot:dump:')).toBe(true);
    expect(armed.context.dirtyShutdown).toBe(false);
  });
});

describe('a session the OS ended to relieve memory pressure', () => {
  const JETSAM_KILL: ProcessTerminationLookup = {
    outcome: 'killed',
    source: 'macos-jetsam',
    at: '2026-07-10T00:00:30.000Z',
    killReason: 'vm-pageshortage',
    victimChosenByPriority: true,
    largestProcessOwned: false,
    residentBytes: 62_914_560,
    reportsRead: 1,
  };

  function bootLine(rig: Rig): Record<string, unknown> | undefined {
    return rig.infos.find((line) => line.event === 'crash-detection.boot');
  }

  function machineDeathLine(rig: Rig): Record<string, unknown> | undefined {
    return rig.infos.find((line) => line.event === 'crash-detection.machine-level-death');
  }

  test('the sentinel names the main process it watches', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    expect(JSON.parse(readFileSync(rig.deps.sentinelPath, 'utf8')).pid).toBe(20480);
  });

  test('a priority-order jetsam kill while another process held the most memory never prompts', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const lastAliveAt = readSentinel(rig).lastAliveAt ?? '';

    rig.setProcessTermination(JETSAM_KILL);
    rig.deps.processId = 30111;
    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);

    expect(rig.processTerminationQueries).toEqual([
      {
        pid: 20480,
        fromMs: Date.parse(lastAliveAt),
        lastWitnessedMs: Date.parse(lastAliveAt),
        toMs: rig.nowMs(),
      },
    ]);
    expect(machineDeathLine(rig)).toMatchObject({
      reason: 'os-memory-pressure',
      class: 'external',
      machineCause: 'os-memory-pressure',
      previousPid: 20480,
      processTermination: JETSAM_KILL,
    });
    expect(JSON.parse(readFileSync(rig.deps.sentinelPath, 'utf8')).pid).toBe(30111);
  });

  test.each([
    ['this app held the most memory', { largestProcessOwned: true }],
    ['the report named no largest process', { largestProcessOwned: null }],
    [
      'the kill targeted the largest compressed-memory holder',
      { killReason: 'vm-compressor-space-shortage', victimChosenByPriority: false },
    ],
    [
      'the kill was for the process’s own memory limit',
      { killReason: 'per-process-limit', victimChosenByPriority: false },
    ],
  ])('a jetsam kill still prompts when %s, and the invitation records it', (_case, overrides) => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    const kill: ProcessTerminationLookup = { ...JETSAM_KILL, ...overrides };
    rig.setProcessTermination(kill);
    expect(bootInvite(createCrashDetection(rig.deps).detectBootCrash()).context.dirtyShutdown).toBe(
      true,
    );
    expect(bootLine(rig)).toMatchObject({ previousPid: 20480, processTermination: kill });
    expect(machineDeathLine(rig)).toBeUndefined();
  });

  test('a kill the Linux journal recorded still prompts, and the boot line names it', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    const kill: ProcessTerminationLookup = {
      outcome: 'killed',
      source: 'linux-journal',
      searched: { since: '2026-07-10T00:00:00.000Z', until: '2026-07-10T00:05:01.000Z' },
      at: '2026-07-10T00:00:30.000000+00:00',
      action: 'oom-kill',
      trigger: null,
    };
    rig.setProcessTermination(kill);
    expect(bootInvite(createCrashDetection(rig.deps).detectBootCrash()).context.dirtyShutdown).toBe(
      true,
    );
    expect(bootLine(rig)).toMatchObject({ previousPid: 20480, processTermination: kill });
    expect(machineDeathLine(rig)).toBeUndefined();
  });

  test.each([
    { mainThread: 'heard', mainTicksObserved: 4 },
    { mainThread: 'never heard', mainTicksObserved: 0 },
  ])(
    'the OS is asked about the time after the last liveness witness, not only the last heartbeat, when the witness $mainThread the main thread',
    ({ mainTicksObserved }) => {
      const rig = makeRig();
      createCrashDetection(rig.deps).detectBootCrash();
      const sentinel = readSentinel(rig);
      const lastAliveMs = Date.parse(sentinel.lastAliveAt ?? '');
      const witnessedMs = lastAliveMs + 5_000;
      rig.setWatchdogRead({
        kind: 'record',
        record: {
          schemaVersion: 1,
          bootId: sentinel.bootId ?? '',
          writtenAt: new Date(witnessedMs).toISOString(),
          tickMs: 5_000,
          blockedForMs: 0,
          mainTicksObserved,
        },
      });

      bootInvite(createCrashDetection(rig.deps).detectBootCrash());
      expect(rig.processTerminationQueries).toMatchObject([
        { pid: 20480, fromMs: lastAliveMs, lastWitnessedMs: witnessedMs },
      ]);
    },
  );

  test('the OS is asked about the time after the last heartbeat when the liveness witness stopped before it', () => {
    const rig = makeRig();
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    const bootId = readSentinel(rig).bootId ?? '';
    const witnessedMs = rig.nowMs();
    rig.advance(60 * 60_000);
    dying.noteAlive();
    const lastAliveMs = Date.parse(readSentinel(rig).lastAliveAt ?? '');
    expect(lastAliveMs).toBeGreaterThan(witnessedMs);
    rig.setWatchdogRead({
      kind: 'record',
      record: {
        schemaVersion: 1,
        bootId,
        writtenAt: new Date(witnessedMs).toISOString(),
        tickMs: 5_000,
        blockedForMs: 0,
        mainTicksObserved: 4,
      },
    });

    bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(rig.processTerminationQueries).toMatchObject([
      { pid: 20480, fromMs: lastAliveMs, lastWitnessedMs: lastAliveMs },
    ]);
  });

  test('a death the OS has no record of still prompts, and says the OS was asked', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();

    bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(bootLine(rig)).toMatchObject({
      previousPid: 20480,
      processTermination: {
        outcome: 'not-killed',
        reportsRead: 0,
        unreadable: 0,
        unparseable: 0,
        skippedNewerOverCap: 0,
      },
    });
  });

  test('the OS is not asked when a reboot, a fresh crash dump or a pid-less sentinel decides first', () => {
    const rebooted = makeRig();
    createCrashDetection(rebooted.deps).detectBootCrash();
    rebooted.setBootSessionUuid('boot-epoch-b');
    expect(createCrashDetection(rebooted.deps).detectBootCrash()).toBeNull();
    expect(rebooted.processTerminationQueries).toEqual([]);

    const dumped = makeRig();
    createCrashDetection(dumped.deps).detectBootCrash();
    seedMinidump(dumped, 'pending/native-crash.dmp', dumped.tick());
    dumped.setProcessTermination(JETSAM_KILL);
    bootInvite(createCrashDetection(dumped.deps).detectBootCrash());
    expect(dumped.processTerminationQueries).toEqual([]);

    const older = makeRig();
    createCrashDetection(older.deps).detectBootCrash();
    const { pid: _pid, ...withoutPid } = JSON.parse(readFileSync(older.deps.sentinelPath, 'utf8'));
    writeFileSync(older.deps.sentinelPath, `${JSON.stringify(withoutPid)}\n`);
    older.setProcessTermination(JETSAM_KILL);
    bootInvite(createCrashDetection(older.deps).detectBootCrash());
    expect(older.processTerminationQueries).toEqual([]);
    expect(bootLine(older)).toMatchObject({ previousPid: null, processTermination: null });
  });
});

describe('a session an installer closed to replace the app', () => {
  function bootLine(rig: Rig): Record<string, unknown> | undefined {
    return rig.infos.find((line) => line.event === 'crash-detection.boot');
  }

  function machineDeathLine(rig: Rig): Record<string, unknown> | undefined {
    return rig.infos.find((line) => line.event === 'crash-detection.machine-level-death');
  }

  function windowsRig(): Rig {
    const rig = makeRig();
    rig.deps.platform = 'win32';
    rig.setBootSessionUuid(null);
    return rig;
  }

  test('an app replaced on disk minutes after the session was last alive never prompts', () => {
    const rig = windowsRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const lastAliveAt = readSentinel(rig).lastAliveAt ?? '';

    rig.advance(90_000);
    const replacedAtMs = rig.nowMs();
    rig.setInstalledAppChangedAtMs(replacedAtMs);
    rig.advance(30_000);
    const sessionB = createCrashDetection(rig.deps);
    expect(sessionB.detectBootCrash()).toBeNull();
    sessionB.notifyRendererReady();
    expect(rig.emitted).toHaveLength(0);

    expect(machineDeathLine(rig)).toMatchObject({
      reason: 'app-reinstalled',
      class: 'external',
      machineCause: 'app-reinstalled',
      lastAliveAt,
      attemptedInstall: null,
      previousPid: 20480,
      installedAppChangedAt: new Date(replacedAtMs).toISOString(),
    });
  });

  test.each([
    ['before the session was last alive', -30_000],
    ['longer after the session was last alive than an install takes', REINSTALL_KILL_WINDOW_MS + 1],
  ])('an app replaced %s still prompts, and the invitation records when', (_case, offsetMs) => {
    const rig = windowsRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const lastAliveMs = Date.parse(readSentinel(rig).lastAliveAt ?? '');

    rig.advance(REINSTALL_KILL_WINDOW_MS + 60_000);
    rig.setInstalledAppChangedAtMs(lastAliveMs + offsetMs);
    expect(bootInvite(createCrashDetection(rig.deps).detectBootCrash()).context.dirtyShutdown).toBe(
      true,
    );
    expect(bootLine(rig)).toMatchObject({
      installedAppChangedAt: new Date(lastAliveMs + offsetMs).toISOString(),
    });
    expect(machineDeathLine(rig)).toBeUndefined();
  });

  test('a session whose main thread had hung still prompts when an installer then replaced the app', () => {
    const rig = windowsRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const bootId = readSentinel(rig).bootId ?? '';

    rig.advance(30_000);
    rig.setWatchdogRead({
      kind: 'record',
      record: {
        schemaVersion: 1,
        bootId,
        writtenAt: new Date(rig.nowMs()).toISOString(),
        tickMs: 5_000,
        blockedForMs: 25_000,
        mainTicksObserved: 4,
      },
    });
    rig.advance(60_000);
    const replacedAtMs = rig.nowMs();
    rig.setInstalledAppChangedAtMs(replacedAtMs);
    rig.advance(30_000);

    expect(bootInvite(createCrashDetection(rig.deps).detectBootCrash()).context.dirtyShutdown).toBe(
      true,
    );
    expect(bootLine(rig)).toMatchObject({
      livenessVerdict: 'blocked',
      installedAppChangedAt: new Date(replacedAtMs).toISOString(),
    });
    expect(machineDeathLine(rig)).toBeUndefined();
  });

  test('an install time the disk cannot give still prompts, and says why it is missing', () => {
    const rig = windowsRig();
    createCrashDetection(rig.deps).detectBootCrash();

    rig.advance(60_000);
    rig.setInstalledAppChange({ kind: 'unreadable', error: 'EPERM' });
    bootInvite(createCrashDetection(rig.deps).detectBootCrash());
    expect(rig.installedAppQueries()).toBe(1);
    expect(bootLine(rig)).toMatchObject({
      installedAppChangedAt: null,
      installedAppChangeError: 'EPERM',
    });
  });

  test('a reinstall over a sentinel from a build that recorded no pid never prompts', () => {
    const rig = windowsRig();
    createCrashDetection(rig.deps).detectBootCrash();
    const { pid: _pid, ...withoutPid } = JSON.parse(readFileSync(rig.deps.sentinelPath, 'utf8'));
    writeFileSync(rig.deps.sentinelPath, `${JSON.stringify(withoutPid)}\n`);

    rig.advance(90_000);
    const replacedAtMs = rig.nowMs();
    rig.setInstalledAppChangedAtMs(replacedAtMs);
    rig.advance(30_000);
    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    expect(machineDeathLine(rig)).toMatchObject({
      reason: 'app-reinstalled',
      class: 'external',
      previousPid: null,
      installedAppChangedAt: new Date(replacedAtMs).toISOString(),
      installedAppChangeError: null,
    });
  });

  test('the install time is not read when a reboot, a fresh crash dump or an update install decides first', () => {
    const rebooted = windowsRig();
    createCrashDetection(rebooted.deps).detectBootCrash();
    rebooted.advance(60_000);
    rebooted.setBootStartedAtMs(rebooted.nowMs());
    rebooted.setInstalledAppChangedAtMs(rebooted.nowMs());
    expect(createCrashDetection(rebooted.deps).detectBootCrash()).toBeNull();
    expect(machineDeathLine(rebooted)?.reason).toBe('system-reboot');
    expect(rebooted.installedAppQueries()).toBe(0);
    expect(machineDeathLine(rebooted)).toMatchObject({
      installedAppChangedAt: null,
      installedAppChangeError: null,
    });

    const dumped = windowsRig();
    createCrashDetection(dumped.deps).detectBootCrash();
    seedMinidump(dumped, 'pending/native-crash.dmp', dumped.tick());
    dumped.setInstalledAppChangedAtMs(dumped.nowMs());
    bootInvite(createCrashDetection(dumped.deps).detectBootCrash());
    expect(dumped.installedAppQueries()).toBe(0);

    const updated = windowsRig();
    createCrashDetection(updated.deps).detectBootCrash();
    updated.setInstallInFlight({
      attemptedVersion: DETECTING_VERSION,
      handoffAt: updated.nowMs(),
      recordedHandoff: true,
    });
    updated.setInstalledAppChangedAtMs(updated.nowMs());
    expect(createCrashDetection(updated.deps).detectBootCrash()).toBeNull();
    expect(machineDeathLine(updated)?.reason).toBe('update-install');
    expect(updated.installedAppQueries()).toBe(0);
  });

  test('a clean quit is never second-guessed by the install time', () => {
    const rig = windowsRig();
    const sessionA = createCrashDetection(rig.deps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();

    rig.advance(60_000);
    rig.setInstalledAppChangedAtMs(rig.nowMs());
    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();
    expect(rig.installedAppQueries()).toBe(0);
    expect(machineDeathLine(rig)).toBeUndefined();
  });
});

describe('when the installed app last changed on disk', () => {
  test('a file just written reads as changed now', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'ok-installed-app-'));
    tmpDirs.push(dir);
    const exePath = join(dir, 'OpenKnowledge.exe');
    const beforeMs = Date.now() - 1_000;
    writeFileSync(exePath, 'MZ');

    const change = readInstalledAppChangeSync(exePath);
    if (change.kind !== 'read') throw new Error(`expected a read, got ${change.error}`);
    expect(change.changedAtMs).toBeGreaterThanOrEqual(beforeMs);
    expect(change.changedAtMs).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  test('the later of creation and metadata change wins, so restored file times do not hide a reinstall', () => {
    expect(
      readInstalledAppChangeSync('OpenKnowledge.exe', () => ({
        birthtimeMs: 1_000,
        ctimeMs: 5_000,
      })),
    ).toEqual({ kind: 'read', changedAtMs: 5_000 });
    expect(
      readInstalledAppChangeSync('OpenKnowledge.exe', () => ({
        birthtimeMs: 7_000,
        ctimeMs: 5_000,
      })),
    ).toEqual({ kind: 'read', changedAtMs: 7_000 });
    expect(
      readInstalledAppChangeSync('OpenKnowledge.exe', () => ({ birthtimeMs: 0, ctimeMs: 0 })),
    ).toEqual({ kind: 'unreadable', error: 'invalid-time' });
  });

  test('a missing executable reads as unreadable with its error code', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'ok-installed-app-'));
    tmpDirs.push(dir);
    expect(readInstalledAppChangeSync(join(dir, 'missing.exe'))).toEqual({
      kind: 'unreadable',
      error: 'ENOENT',
    });
  });
});

describe('when the sentinel cannot be written', () => {
  function fillDisk(rig: Rig): void {
    fullDisk.paths.add(rig.deps.sentinelPath);
  }

  function freeDisk(rig: Rig): void {
    fullDisk.paths.delete(rig.deps.sentinelPath);
  }

  function writeFailedLines(lines: Record<string, unknown>[]): Record<string, unknown>[] {
    return lines.filter((line) => line.event === 'crash-detection.sentinel-write-failed');
  }

  test('a failed arm is one error, and the heartbeat that lands the sentinel logs that it armed late', () => {
    const rig = makeRig();
    fillDisk(rig);
    const detection = createCrashDetection(rig.deps);

    detection.detectBootCrash();
    const armFailedAt = new Date(rig.nowMs()).toISOString();

    expect(existsSync(rig.deps.sentinelPath)).toBe(false);
    expect(writeFailedLines(rig.errors)).toEqual([
      expect.objectContaining({ context: 'arm', sentinelArmed: false, failureCount: 1 }),
    ]);
    expect(writeFailedLines(rig.warnings)).toEqual([]);

    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    detection.noteAlive();
    expect(writeFailedLines(rig.warnings)).toEqual([
      expect.objectContaining({ context: 'alive', sentinelArmed: false, failureCount: 2 }),
    ]);

    freeDisk(rig);
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    detection.noteAlive();

    expect(existsSync(rig.deps.sentinelPath)).toBe(true);
    expect(
      rig.infos.filter((line) => line.event === 'crash-detection.sentinel-armed-late'),
    ).toEqual([expect.objectContaining({ context: 'alive', armFailedAt, failureCount: 2 })]);
    expect(writeFailedLines(rig.errors)).toHaveLength(1);
  });

  test('a crash after a failed arm is still reported, and its breadcrumb names the failed arm', () => {
    const rig = makeRig();
    fillDisk(rig);
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    const armFailedAt = new Date(rig.nowMs()).toISOString();
    freeDisk(rig);
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    dying.noteAlive();

    rig.advance(5 * 60_000);
    bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    const breadcrumb = rig.infos.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.previousSentinelWriteFailures).toEqual({
      count: 1,
      firstFailedAt: armFailedAt,
      lastFailedAt: armFailedAt,
      contexts: ['arm'],
    });
  });

  test('repeated heartbeat failures stay one warning each and never escalate', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();
    fillDisk(rig);

    for (let i = 0; i < 7; i++) {
      rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
      detection.noteAlive();
    }

    expect(writeFailedLines(rig.warnings).map((line) => line.failureCount)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
    expect(writeFailedLines(rig.warnings).every((line) => line.sentinelArmed === true)).toBe(true);
    expect(rig.errors).toEqual([]);

    freeDisk(rig);
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    detection.noteAlive();
    expect(rig.infos.some((line) => line.event === 'crash-detection.sentinel-armed-late')).toBe(
      false,
    );
    expect(readSentinel(rig).writeFailures).toEqual(
      expect.objectContaining({ count: 7, contexts: ['alive'] }),
    );
  });

  test.each([
    ['os-shutdown', (detection: CrashDetection) => detection.noteOsShutdown(['restart'])],
    ['suspend', (detection: CrashDetection) => detection.noteSuspend()],
    ['resume', (detection: CrashDetection) => detection.noteResume()],
  ] as const)(
    'a failed %s write stays a warning and is recorded by the next write that lands',
    (context, note) => {
      const rig = makeRig();
      const detection = createCrashDetection(rig.deps);
      detection.detectBootCrash();
      fillDisk(rig);

      note(detection);

      expect(writeFailedLines(rig.warnings)).toEqual([
        expect.objectContaining({ context, sentinelArmed: true, failureCount: 1 }),
      ]);
      expect(rig.errors).toEqual([]);

      freeDisk(rig);
      rig.advance(10_000);
      detection.noteAlive();
      expect(readSentinel(rig).writeFailures).toEqual(
        expect.objectContaining({ count: 1, contexts: [context] }),
      );
    },
  );

  test('a shutdown marker whose write failed lands with the next heartbeat and still suppresses', () => {
    const rig = makeRig();
    const detection = createCrashDetection(rig.deps);
    detection.detectBootCrash();
    fillDisk(rig);
    detection.noteOsShutdown(['restart']);
    freeDisk(rig);
    rig.advance(10_000);
    detection.noteAlive();

    expect(createCrashDetection(rig.deps).detectBootCrash()).toBeNull();

    const breadcrumb = rig.warnings.find(
      (line) => line.event === 'crash-detection.machine-level-death',
    );
    expect(breadcrumb?.reason).toBe('os-shutdown');
    expect(breadcrumb?.previousSentinelWriteFailures).toEqual(
      expect.objectContaining({ count: 1, contexts: ['os-shutdown'] }),
    );
  });

  test('a crash after an earlier run of failed writes names the run a later write carried, not the shutdown write that never landed', () => {
    const rig = makeRig();
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    fillDisk(rig);
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    dying.noteAlive();
    const firstFailedAt = new Date(rig.nowMs()).toISOString();
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    dying.noteAlive();
    const lastFailedAt = new Date(rig.nowMs()).toISOString();
    freeDisk(rig);
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    dying.noteAlive();
    fillDisk(rig);
    dying.noteOsShutdown(['restart']);
    freeDisk(rig);

    expect(writeFailedLines(rig.warnings).at(-1)).toEqual(
      expect.objectContaining({ context: 'os-shutdown', failureCount: 3 }),
    );
    expect(readSentinel(rig).pendingOsShutdownAt).toBeUndefined();

    bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    const breadcrumb = rig.infos.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.previousSentinelWriteFailures).toEqual({
      count: 2,
      firstFailedAt,
      lastFailedAt,
      contexts: ['alive'],
    });
  });

  test('a failed arm and a failed heartbeat both survive later landed writes into the next boot', () => {
    const rig = makeRig();
    fillDisk(rig);
    const dying = createCrashDetection(rig.deps);
    dying.detectBootCrash();
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    dying.noteAlive();
    freeDisk(rig);
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    dying.noteAlive();
    rig.advance(SENTINEL_HEARTBEAT_INTERVAL_MS);
    dying.noteAlive();

    bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    const breadcrumb = rig.infos.find((line) => line.event === 'crash-detection.boot');
    expect(breadcrumb?.previousSentinelWriteFailures).toEqual(
      expect.objectContaining({ count: 2, contexts: ['arm', 'alive'] }),
    );
  });

  test('a previous sentinel that carried no write failures, or a malformed record of them, logs null', () => {
    const rig = makeRig();
    createCrashDetection(rig.deps).detectBootCrash();
    bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    const sentinel = readSentinel(rig);
    writeFileSync(
      rig.deps.sentinelPath,
      `${JSON.stringify({ ...sentinel, writeFailures: { count: 'many', contexts: 'arm' } })}\n`,
    );
    bootInvite(createCrashDetection(rig.deps).detectBootCrash());

    const breadcrumbs = rig.infos.filter((line) => line.event === 'crash-detection.boot');
    expect(breadcrumbs.map((line) => line.previousSentinelWriteFailures)).toEqual([null, null]);
  });
});
