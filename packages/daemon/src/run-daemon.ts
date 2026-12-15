import { mkdirSync, realpathSync } from 'node:fs';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import type { RelPath } from './asset-model.ts';
import { toPosix } from './folder-escape.ts';
import { FolderLock } from './folder-lock.ts';
import {
  type AssetTouchSignals,
  type FolderEvent,
  type FolderWatcherConfig,
  type FolderWatchPolicy,
  startFolderWatcher,
  type WatcherIntake,
} from './folder-watcher.ts';
import type { LaneRouter } from './lane.ts';

interface RunDaemonOptions {
  readonly folder: string;
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly stateDir: string;
  readonly router: LaneRouter;
  readonly createDiscoveryRouter?: () => LaneRouter;
  readonly onBatch: (batch: readonly FolderEvent[]) => void | Promise<void>;
  readonly onAssetTouch: (
    relPaths: readonly RelPath[],
    unlinked: readonly RelPath[],
    signals?: AssetTouchSignals,
  ) => void;
  readonly intake?: WatcherIntake;
  readonly onError?: FolderWatcherConfig['onError'];
  readonly onFolderGone?: FolderWatcherConfig['onFolderGone'];
  readonly onEntryError?: FolderWatcherConfig['onEntryError'];
  readonly holdbackMs?: number;
  readonly watch?: boolean;
  readonly readDocument?: FolderWatcherConfig['readDocument'];
}

export type RunDaemonConfig = RunDaemonOptions & FolderWatchPolicy;

export interface RunningDaemon {
  readonly folder: string;
  readonly workspaceId: string;
  readonly serverUrl: string;
  readonly lockPath: string;
  stopWatching(): Promise<void>;
  refreshWatching(): Promise<boolean>;
  stop(): Promise<void>;
}

const UNWATCHED: Awaited<ReturnType<typeof startFolderWatcher>> = {
  close: async () => {},
  refresh: async () => false,
};

export async function runDaemon(config: RunDaemonConfig): Promise<RunningDaemon> {
  const folder = canonicalizeFolder(config.folder);
  mkdirSync(config.stateDir, { recursive: true, mode: cloudStateDirectoryMode(config.stateDir) });
  const stateDir = realpathSync(config.stateDir);
  if (isWithin(stateDir, folder)) {
    throw new Error(
      `State directory '${stateDir}' must live outside the bound folder '${folder}': ` +
        `the daemon never writes its own files into user content.`,
    );
  }

  const lock = FolderLock.acquire({ folder, stateDir });

  let watcher: Awaited<ReturnType<typeof startFolderWatcher>> = UNWATCHED;
  try {
    if (config.watch !== false)
      watcher = await startFolderWatcher({
        folder,
        router: config.router,
        ...(config.createDiscoveryRouter !== undefined && {
          createDiscoveryRouter: config.createDiscoveryRouter,
        }),
        onBatch: config.onBatch,
        ...(config.readDocument !== undefined && { readDocument: config.readDocument }),
        onAssetTouch: config.onAssetTouch,
        ...(config.intake !== undefined && { intake: config.intake }),
        ...(config.onError !== undefined && { onError: config.onError }),
        ...(config.onFolderGone !== undefined && { onFolderGone: config.onFolderGone }),
        ...(config.onEntryError !== undefined && { onEntryError: config.onEntryError }),
        ...(config.holdbackMs !== undefined && { holdbackMs: config.holdbackMs }),
        ...(config.createIgnored === undefined
          ? { ignored: config.ignored }
          : {
              createIgnored: config.createIgnored,
              onRescan: config.onRescan,
              refreshIntervalMs: config.refreshIntervalMs,
            }),
      });
  } catch (err) {
    lock.release();
    throw err;
  }

  let watching = true;
  let stopped = false;
  const stopWatching = async (): Promise<void> => {
    if (!watching) return;
    await watcher.close();
    watching = false;
  };
  return {
    folder,
    workspaceId: config.workspaceId,
    serverUrl: config.serverUrl,
    lockPath: lock.lockPath,
    stopWatching,
    refreshWatching: () => watcher.refresh(),
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      try {
        await stopWatching();
      } finally {
        lock.release();
      }
    },
  };
}

function canonicalizeFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(
      `Cannot bind '${folder}': the folder does not exist or is not accessible` +
        (code === undefined ? '' : ` (${code})`) +
        '.',
    );
  }
}

function isWithin(child: string, parent: string): boolean {
  const c = toPosix(child);
  const p = toPosix(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith('/') ? p : `${p}/`);
}
