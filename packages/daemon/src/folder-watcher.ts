import { once } from 'node:events';
import { existsSync, realpathSync, type Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { nextFreshnessDelayMs } from '@inkeep/openknowledge-server';
import type { WatcherDecisionRecorder } from '@inkeep/openknowledge-server/watcher-decisions';
import { watch } from 'chokidar';
import type { RelevanceToken } from './activity-settler.ts';
import type { RelPath } from './asset-model.ts';
import { DETECTOR_POLICY } from './bulk-policy.ts';
import { classifyDiskEntry } from './disk-links.ts';
import {
  type DocTarget,
  type FoundDoc,
  resolveDocTarget,
  type UnadmittedDoc,
} from './doc-target.ts';
import { isMissingEntry } from './errno.ts';
import type { subscribeCoreFolderChanges } from './folder-core-watcher.ts';
import { createFolderFailureReporter } from './folder-diagnostics.ts';
import { resolveWithinFolder, toPosix } from './folder-escape.ts';
import { openNativeFolderWatcher, type RegisteredFolderWatcher } from './folder-native-watcher.ts';
import type { LaneRouter } from './lane.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';

const DEFAULT_HOLDBACK_MS = 50;
const DEFAULT_REFRESH_INTERVAL_MS = 30_000;

export const REVIEWED_UNLINK = Symbol('reviewed-unlink');

export interface FileChangeObservation {
  readonly local: FoundDoc;
  readonly baseText: string | null;
  accounted: boolean;
}

export interface ObservedDocument {
  readonly target: DocTarget | UnadmittedDoc<unknown>;
  readonly observation?: FileChangeObservation;
}

export type FolderEvent =
  | {
      kind: 'add';
      relPath: string;
      absPath: string;
      content: string;
      observation?: FileChangeObservation;
      signals?: readonly RelevanceToken[];
    }
  | {
      kind: 'change';
      relPath: string;
      absPath: string;
      content: string;
      observation?: FileChangeObservation;
      signals?: readonly RelevanceToken[];
    }
  | {
      kind: 'unlink';
      relPath: string;
      absPath: string;
      signals?: readonly RelevanceToken[];
      readonly [REVIEWED_UNLINK]?: true;
    }
  | { kind: 'addDir'; relPath: string; absPath: string; signals?: readonly RelevanceToken[] }
  | { kind: 'unlinkDir'; relPath: string; absPath: string; signals?: readonly RelevanceToken[] };

export type RawEventKind = 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir';

export type WatcherSignal = RelevanceToken | typeof REVIEWED_UNLINK | null;

export type AssetTouchSignals = ReadonlyMap<RelPath, readonly RelevanceToken[]>;

export interface WatcherIntake {
  signal(kind: RawEventKind, relPath: string): WatcherSignal;
  settle(signals: readonly RelevanceToken[], verdict: 'relevant' | 'irrelevant'): void;
  overflow(): void;
}

type FolderWatchPredicate = (
  relPath: string,
  absPath: string,
  isDirectory: boolean | null,
) => boolean;

export type FolderWatchPolicy =
  | {
      readonly ignored?: FolderWatchPredicate;
      readonly createIgnored?: never;
      readonly onRescan?: never;
      readonly refreshIntervalMs?: never;
    }
  | {
      readonly ignored?: never;
      readonly createIgnored: () => FolderWatchPredicate;
      readonly onRescan?: () => void | Promise<void>;
      readonly refreshIntervalMs?: number;
    };

interface FolderWatcherOptions {
  readonly folder: string;
  readonly router: LaneRouter;
  readonly createDiscoveryRouter?: () => LaneRouter;
  readonly onBatch: (batch: readonly FolderEvent[]) => void | Promise<void>;
  readonly onAssetTouch: (
    relPaths: readonly RelPath[],
    unlinked: readonly RelPath[],
    signals?: AssetTouchSignals,
  ) => void;
  readonly intake?: WatcherIntake;
  readonly maxPendingPaths?: number;
  readonly onError?: (err: unknown, context: 'batch-handler' | 'watcher') => void;
  readonly onFolderGone?: () => void;
  readonly onEntryError?: (err: unknown) => void;
  readonly holdbackMs?: number;
  readonly readDocument?: (relPath: string) => Promise<ObservedDocument>;
  readonly logger?: DaemonLogger;
  readonly onDecision?: WatcherDecisionRecorder;
}

export type FolderWatcherConfig = FolderWatcherOptions & FolderWatchPolicy;

export interface FolderWatcherHandle {
  close(): Promise<void>;
}

interface PendingRaw {
  kind: RawEventKind;
  readonly signals: RelevanceToken[];
  reviewedUnlink: boolean;
}

interface RawEvent {
  readonly kind: RawEventKind;
  readonly absPath: string;
  readonly signals: readonly RelevanceToken[];
  readonly reviewedUnlink: boolean;
}

const NO_SIGNALS: readonly RelevanceToken[] = Object.freeze([]);

export async function startFolderWatcher(
  config: FolderWatcherConfig,
): Promise<FolderWatcherHandle & { refresh(): Promise<boolean> }> {
  const native = process.platform === 'win32' && config.onRescan !== undefined;
  return startFolderWatcherWithBackend(config, { kind: native ? 'native' : 'chokidar' });
}

type FolderWatcherBackend =
  | { readonly kind: 'chokidar' }
  | { readonly kind: 'native'; readonly subscribe?: typeof subscribeCoreFolderChanges };

export async function startFolderWatcherWithBackend(
  config: FolderWatcherConfig,
  requestedBackend: FolderWatcherBackend,
): Promise<FolderWatcherHandle & { refresh(): Promise<boolean> }> {
  if (requestedBackend.kind === 'native' && config.onRescan === undefined)
    throw new Error('The native folder watcher requires an authoritative rescan handler.');
  const backend = requestedBackend;
  const holdbackMs = config.holdbackMs ?? DEFAULT_HOLDBACK_MS;
  const createIgnored = config.createIgnored;
  let canonicalFolder: string;
  try {
    canonicalFolder = realpathSync(config.folder);
  } catch {
    canonicalFolder = config.folder;
  }

  function createRegistration(predicate: FolderWatcherConfig['ignored']) {
    const registration = {
      predicate,
      excludedDirectories: new Map<string, string>(),
      ignored: (absPath: string, stats?: Stats): boolean => {
        if (
          stats !== undefined &&
          !stats.isFile() &&
          !stats.isDirectory() &&
          !stats.isSymbolicLink()
        )
          return true;
        if (registration.predicate === undefined) return false;
        const rel = toPosix(relative(canonicalFolder, absPath));
        if (rel === '' || rel === '.') return false;
        const excluded = registration.predicate(rel, absPath, stats?.isDirectory() ?? null);
        if (stats?.isDirectory()) {
          if (excluded) registration.excludedDirectories.set(absPath, rel);
          else registration.excludedDirectories.delete(absPath);
        }
        return excluded;
      },
    };
    return registration;
  }
  let registration = createRegistration(createIgnored?.() ?? config.ignored);

  const maxPending = config.maxPendingPaths ?? DETECTOR_POLICY.maxDirtyPathHints;
  const intake = config.intake;
  let pending = new Map<string, PendingRaw>();
  let batchTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = 0;
  let closed = false;
  const activeWork = new Set<Promise<void>>();
  const unreportedFailures: unknown[] = [];
  let closePromise: Promise<void> | null = null;
  let refreshing: Promise<boolean> | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let registrationReady = false;
  const watchers = new Set<RegisteredFolderWatcher>();
  let watcher: RegisteredFolderWatcher;
  let recovering = false;
  let recoveryRequested = false;
  let nextRecoveryAt = 0;
  let cancelRecoveryWait: (() => void) | null = null;
  let policyRescan = Promise.resolve();

  const reportEntryFailure = createFolderFailureReporter(
    config.logger ?? getDaemonLogger('ok-daemon-folder-watcher'),
  );
  const reportError = (err: unknown, context: 'batch-handler' | 'watcher' | 'entry'): void => {
    if (context === 'entry') {
      if (config.onEntryError !== undefined) config.onEntryError(err);
      else reportEntryFailure('entry', err);
    } else config.onError?.(err, context);
  };

  function drainPending(verdict: 'relevant' | 'irrelevant'): void {
    const signals = [...pending.values()].flatMap((entry) => entry.signals);
    pending = new Map();
    if (signals.length > 0) intake?.settle(signals, verdict);
  }

  function arm(): void {
    batchTimer ||= setTimeout(flush, holdbackMs);
  }

  const reportBatchError = (err: unknown, context: 'batch-handler' | 'watcher' | 'entry'): void => {
    try {
      reportError(err, context);
    } catch (reporterError) {
      unreportedFailures.push(err, reporterError);
    }
  };

  function ownWork(
    run: () => void | Promise<void>,
    context: 'batch-handler' | 'entry',
  ): Promise<void> {
    const completion = Promise.resolve()
      .then(run)
      .catch((error: unknown) => reportBatchError(error, context))
      .then(() => {
        activeWork.delete(completion);
      });
    activeWork.add(completion);
    return completion;
  }

  function flush(): void {
    batchTimer = null;
    if (pending.size === 0) return;
    const batch: RawEvent[] = [...pending].map(([absPath, entry]) => ({ ...entry, absPath }));
    pending = new Map();
    inFlight += batch.length;
    ownWork(async () => {
      try {
        if (
          batch.some(
            ({ absPath }) => absPath.endsWith('/.gitignore') || absPath.endsWith('\\.gitignore'),
          )
        )
          await refresh();
        await processBatch(batch, canonicalFolder, config, reportBatchError);
      } catch (error) {
        for (const event of batch) intake?.settle(event.signals, 'relevant');
        throw error;
      } finally {
        inFlight -= batch.length;
      }
    }, 'entry');
  }

  function queue(kind: RawEventKind, absPath: string): void {
    if (closed) return;
    const signal = intake?.signal(kind, toPosix(relative(canonicalFolder, absPath))) ?? null;
    const reviewedUnlink = signal === REVIEWED_UNLINK;
    const token = reviewedUnlink ? null : signal;
    const existing = pending.get(absPath);
    if (existing !== undefined) {
      existing.kind = kind;
      existing.reviewedUnlink = reviewedUnlink;
      if (token !== null) existing.signals.push(token);
    } else {
      if (pending.size + inFlight >= maxPending) {
        drainPending('relevant');
        intake?.overflow();
      }
      pending.set(absPath, { kind, signals: token === null ? [] : [token], reviewedUnlink });
    }
    arm();
  }

  function letGoOfFolder(): void {
    if (closed) return;
    closed = true;
    cancelRecoveryWait?.();
    if (refreshTimer !== null) clearInterval(refreshTimer);
    if (batchTimer) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    drainPending('relevant');
    for (const target of watchers)
      target.close().catch((error: unknown) => reportEntryFailure('registration', error));
    ownWork(() => config.onFolderGone?.(), 'batch-handler');
  }

  function letGoIfFolderGone(): boolean {
    if (closed || existsSync(canonicalFolder)) return false;
    letGoOfFolder();
    return true;
  }

  async function closeWatcher(target: RegisteredFolderWatcher): Promise<void> {
    await target.close();
    watchers.delete(target);
  }

  function recoverNative(): void {
    if (closed) return;
    recoveryRequested = true;
    if (recovering) return;
    recovering = true;
    ownWork(async () => {
      try {
        do {
          if (closed) return;
          const delay = nextRecoveryAt - performance.now();
          if (delay > 0) {
            const waiting = Promise.withResolvers<void>();
            const timer = setTimeout(waiting.resolve, delay);
            timer.unref();
            cancelRecoveryWait = () => {
              clearTimeout(timer);
              waiting.resolve();
            };
            await waiting.promise;
            cancelRecoveryWait = null;
          }
          if (closed) return;
          recoveryRequested = false;
          const started = performance.now();
          try {
            intake?.overflow();
            const changed = await refresh();
            if (!closed) {
              if (changed) await policyRescan;
              else await config.onRescan?.();
            }
          } catch (error) {
            reportBatchError(error, 'batch-handler');
          } finally {
            const finished = performance.now();
            nextRecoveryAt = finished + nextFreshnessDelayMs(finished - started, 0);
          }
          if (!closed && recoveryRequested) await nextTurn();
        } while (!closed && recoveryRequested);
      } finally {
        recovering = false;
      }
    }, 'batch-handler');
  }

  async function openWatcher(policy: ReturnType<typeof createRegistration>) {
    if (backend.kind === 'native') {
      let next: RegisteredFolderWatcher | undefined;
      next = await openNativeFolderWatcher({
        folder: canonicalFolder,
        ...(backend.subscribe === undefined ? {} : { subscribe: backend.subscribe }),
        ignored: policy.ignored,
        excludedDirectories: policy.excludedDirectories,
        maxPendingPaths: maxPending,
        onEvent: (kind, path) => {
          if (!letGoIfFolderGone()) queue(kind, path);
        },
        onRecovery: () => {
          if (!letGoIfFolderGone()) recoverNative();
        },
        onRootGone: letGoOfFolder,
        onEntryError: (error) => reportBatchError(error, 'entry'),
        onError: (error) => {
          if (letGoIfFolderGone()) return;
          if (!registrationReady || next === watcher) reportBatchError(error, 'watcher');
          else reportEntryFailure('registration', error);
        },
      });
      watchers.add(next);
      return next;
    }
    const changedPaths = new Map<string, string>();
    const next = watch(canonicalFolder, {
      ignoreInitial: true,
      followSymlinks: false,
      ignored: policy.ignored,
    });
    watchers.add(next);
    next.on('add', (p) => queue('add', p));
    next.on('change', (p) => {
      changedPaths.set(resolve(p), p);
      queue('change', p);
    });
    next.on('unlink', (p) => {
      changedPaths.delete(resolve(p));
      queue('unlink', p);
    });
    next.on('addDir', (p) => queue('addDir', p));
    next.on('unlinkDir', (p) => queue('unlinkDir', p));
    next.on('raw', (event, p, details) => {
      if (letGoIfFolderGone()) return;
      if (
        (event !== 'change' && event !== 'rename') ||
        typeof details !== 'object' ||
        details === null ||
        !('watchedPath' in details) ||
        typeof details.watchedPath !== 'string'
      )
        return;
      let path = resolve(details.watchedPath);
      if (!changedPaths.has(path)) {
        if (typeof p !== 'string') return;
        path = resolve(path, p);
      }
      const publicPath = changedPaths.get(path);
      if (publicPath !== undefined && existsSync(publicPath)) queue('change', publicPath);
    });
    next.on('error', (err) => {
      if (!registrationReady || next === watcher) reportError(err, 'watcher');
      else reportEntryFailure('registration', err);
    });
    try {
      await once(next, 'ready');
      return next;
    } catch (error) {
      await closeWatcher(next);
      throw error;
    }
  }

  watcher = await openWatcher(registration);
  registrationReady = true;
  watcher.activate?.();

  function refresh(): Promise<boolean> {
    if (closed || !registrationReady || createIgnored === undefined || letGoIfFolderGone())
      return Promise.resolve(false);
    refreshing ??= (async () => {
      for (const retired of watchers) {
        if (retired !== watcher) await closeWatcher(retired);
      }
      const nextIgnored = createIgnored();
      let changed = Object.keys(watcher.getWatched()).some((path) => {
        const relPath = toPosix(relative(canonicalFolder, path));
        return (
          relPath !== '' &&
          relPath !== '.' &&
          relPath !== '..' &&
          !relPath.startsWith('../') &&
          nextIgnored(relPath, path, true)
        );
      });
      if (!changed) {
        for (const [path, relPath] of registration.excludedDirectories) {
          try {
            if (!(await lstat(path)).isDirectory()) {
              registration.excludedDirectories.delete(path);
              continue;
            }
          } catch (error) {
            if (isMissingEntry(error)) registration.excludedDirectories.delete(path);
            else reportError(error, 'entry');
            continue;
          }
          if (!nextIgnored(relPath, path, true)) {
            changed = true;
            break;
          }
        }
      }
      if (!changed) {
        registration.predicate = nextIgnored;
        return false;
      }
      const nextRegistration = createRegistration(nextIgnored);
      const next = await openWatcher(nextRegistration);
      if (closed) {
        await closeWatcher(next);
        return false;
      }
      const previous = watcher;
      watcher = next;
      registration = nextRegistration;
      watcher.activate?.();
      policyRescan = ownWork(() => {
        if (!closed) return config.onRescan?.();
      }, 'batch-handler');
      await closeWatcher(previous);
      return true;
    })()
      .catch((error: unknown) => {
        reportEntryFailure('registration', error);
        return false;
      })
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  }

  if (createIgnored !== undefined) {
    refreshTimer = setInterval(() => {
      void refresh();
    }, config.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS);
    refreshTimer.unref?.();
  }

  return {
    refresh,
    close: (): Promise<void> => {
      if (closePromise !== null) return closePromise;
      closed = true;
      cancelRecoveryWait?.();
      if (refreshTimer !== null) clearInterval(refreshTimer);
      if (batchTimer) {
        clearTimeout(batchTimer);
        batchTimer = null;
      }
      drainPending('relevant');
      closePromise = (async () => {
        const nativeOutcomes: PromiseSettledResult<void>[] = [];
        const outcomes = await Promise.allSettled([
          (async () => {
            await refreshing;
            nativeOutcomes.push(...(await Promise.allSettled([...watchers].map(closeWatcher))));
          })(),
          ...activeWork,
        ]);
        const failures = unreportedFailures.splice(0);
        for (const outcome of [...nativeOutcomes, ...outcomes]) {
          if (outcome.status === 'rejected') failures.push(outcome.reason);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, 'Folder watcher cleanup failed');
      })().catch((error: unknown) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    },
  };
}

async function processBatch(
  raw: readonly RawEvent[],
  canonicalFolder: string,
  config: FolderWatcherConfig,
  reportError: (err: unknown, context: 'batch-handler' | 'watcher' | 'entry') => void,
): Promise<void> {
  const out: FolderEvent[] = [];
  const touched = new Set<RelPath>();
  const unlinked = new Set<RelPath>();
  const assetSignals = new Map<RelPath, RelevanceToken[]>();
  const decide = config.onDecision;
  const settle = (signals: readonly RelevanceToken[], verdict: 'relevant' | 'irrelevant'): void => {
    if (signals.length > 0) config.intake?.settle(signals, verdict);
  };
  const withSignals = <T extends FolderEvent>(event: T, signals: readonly RelevanceToken[]): T =>
    config.intake === undefined && signals.length === 0 ? event : { ...event, signals };
  const router = config.createDiscoveryRouter?.() ?? config.router;
  for (const ev of raw) {
    if (
      classifyDiskEntry(canonicalFolder, toPosix(relative(canonicalFolder, ev.absPath))).kind ===
      'link'
    ) {
      decide?.('drop-link', ev.kind, ev.absPath);
      settle(ev.signals, 'irrelevant');
      continue;
    }
    let resolution: ReturnType<typeof resolveWithinFolder>;
    try {
      resolution = resolveWithinFolder(ev.absPath, canonicalFolder);
    } catch {
      decide?.('drop-stat-failed', ev.kind, ev.absPath);
      settle(ev.signals, 'relevant');
      continue;
    }
    if (resolution.escaped) {
      decide?.('drop-symlink-escape', ev.kind, ev.absPath);
      settle(ev.signals, 'irrelevant');
      continue;
    }
    const relPath = toPosix(relative(canonicalFolder, resolution.canonical));
    if (ev.kind === 'addDir' || ev.kind === 'unlinkDir') {
      decide?.('dispatched', ev.kind, ev.absPath);
      out.push(withSignals({ kind: ev.kind, relPath, absPath: ev.absPath }, ev.signals));
      continue;
    }
    try {
      const routed = router.route(relPath);
      if (routed.lane === 'asset') {
        decide?.('dispatched', ev.kind, ev.absPath);
        touched.add(routed.relPath);
        if (ev.kind === 'unlink') unlinked.add(routed.relPath);
        else unlinked.delete(routed.relPath);
        if (ev.signals.length > 0) {
          const held = assetSignals.get(routed.relPath);
          if (held === undefined) assetSignals.set(routed.relPath, [...ev.signals]);
          else held.push(...ev.signals);
        }
      }
      if (routed.lane === 'out-of-scope') {
        decide?.('drop-filter-excluded', ev.kind, ev.absPath);
        settle(ev.signals, 'irrelevant');
      }
      if (routed.lane !== 'document') continue;
      const built = await buildFileEvent(
        ev.kind,
        ev.absPath,
        relPath,
        canonicalFolder,
        config.logger ?? getDaemonLogger('ok-daemon-folder-watcher'),
        config.readDocument,
        decide,
      );
      if (built === null) {
        settle(ev.signals, 'relevant');
        continue;
      }
      if (built === 'excluded') {
        settle(ev.signals, 'irrelevant');
        continue;
      }
      decide?.('dispatched', ev.kind, ev.absPath);
      out.push(
        built.kind === 'unlink' && ev.reviewedUnlink && ev.signals.length === 0
          ? { ...built, signals: ev.signals, [REVIEWED_UNLINK]: true }
          : withSignals(built, ev.signals),
      );
    } catch (error) {
      decide?.('drop-read-failed', ev.kind, ev.absPath);
      settle(ev.signals, 'relevant');
      reportError(error, 'entry');
    }
  }

  if (touched.size > 0) {
    try {
      config.onAssetTouch([...touched], [...unlinked], assetSignals);
    } catch (err) {
      reportError(err, 'batch-handler');
    } finally {
      for (const signals of assetSignals.values()) settle(signals, 'relevant');
    }
  }
  if (out.length > 0) {
    try {
      await config.onBatch(out);
    } catch (err) {
      reportError(err, 'batch-handler');
    } finally {
      for (const event of out) settle(event.signals ?? NO_SIGNALS, 'relevant');
    }
  }
}

async function buildFileEvent(
  kind: 'add' | 'change' | 'unlink',
  absPath: string,
  relPath: string,
  canonicalFolder: string,
  log: DaemonLogger,
  readDocument: FolderWatcherConfig['readDocument'],
  decide: WatcherDecisionRecorder | undefined,
): Promise<FolderEvent | 'excluded' | null> {
  if (kind === 'unlink') return { kind, relPath, absPath };
  const observed =
    readDocument === undefined
      ? { target: await resolveDocTarget(canonicalFolder, relPath) }
      : await readDocument(relPath);
  const local = observed.target;
  switch (local.kind) {
    case 'found':
      return {
        kind,
        relPath,
        absPath,
        content: local.text,
        ...(observed.observation === undefined ? {} : { observation: observed.observation }),
      };
    case 'absent':
      decide?.('drop-read-failed', kind, absPath);
      return null;
    case 'unadmitted':
      return null;
    case 'refused':
      decide?.(
        local.refusal === 'not-a-file' || local.refusal === 'symlink-cycle'
          ? 'drop-stat-failed'
          : 'drop-symlink-escape',
        kind,
        absPath,
      );
      log.warn(
        { relPath, refusal: local.refusal },
        'watcher skipped a change it refused to read; the path must be a regular file inside the folder',
      );
      return local.refusal === 'not-a-file' || local.refusal === 'symlink-cycle'
        ? null
        : 'excluded';
    case 'undetermined':
      throw local.cause;
  }
}
