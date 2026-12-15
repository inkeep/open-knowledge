import type { SpawnOptions } from 'node:child_process';
import { join, win32 } from 'node:path';
import { resolveHelperBundleBinary } from '@inkeep/openknowledge-core/helper-bundle';
import { KEEPALIVE_MAX_RECONNECT_BACKOFF_MS } from '@inkeep/openknowledge-core/keepalive';
import { enrichedSpawnEnv } from '@inkeep/openknowledge-server';
import { withoutAppCrashHandler } from './app-crash-handler-env.ts';
import type { SpawnedServerStopMode } from './spawned-server-stop.ts';

export interface ResolveDetachedSpawnArgsInput {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly parentExecPath: string;
  readonly bundleCliMjsPath: string;
  readonly reactShellDistDir: string;
  readonly contentDir: string;
  readonly spawnErrorLogFd: number;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly singleFile?: string;
  readonly projectDir?: string;
  readonly sqliteNativeRoot?: string;
  readonly terminalAuthAvailable?: boolean;
  readonly devPageOrigin?: string;
  readonly reimportMissingDatabase?: boolean;
}

export const TERMINAL_AUTH_ARG = '--terminal-auth';

export const REIMPORT_ARG = '--reimport';

const SINGLE_FILE_IDLE_SHUTDOWN_MS = 2 * KEEPALIVE_MAX_RECONNECT_BACKOFF_MS;

export const DEV_PAGE_ORIGIN_ARG = '--dev-page-origin';

export function resolveDetachedNodeExecutable(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  parentExecPath: string,
): string {
  return platform === 'darwin' && isPackaged
    ? resolveHelperBundleBinary(parentExecPath)
    : parentExecPath;
}

export function resolveDetachedSqliteNativeRoot(input: {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly mainDir: string;
}): string {
  return input.isPackaged
    ? join(input.resourcesPath, 'cli', 'dist', 'sqlite-native')
    : join(input.mainDir, '..', '..', '..', 'sqlite-storage', 'native');
}

export interface ResolvedDetachedSpawnArgs {
  readonly stopMode: SpawnedServerStopMode;
  readonly file: string;
  readonly args: readonly string[];
  readonly opts: SpawnOptions;
}

export function resolveDetachedSpawnArgs(
  input: ResolveDetachedSpawnArgsInput,
): ResolvedDetachedSpawnArgs {
  const {
    platform,
    isPackaged,
    parentExecPath,
    bundleCliMjsPath,
    reactShellDistDir,
    contentDir,
    spawnErrorLogFd,
    env,
    singleFile,
    projectDir: brainDir,
    sqliteNativeRoot,
    terminalAuthAvailable,
    devPageOrigin,
    reimportMissingDatabase,
  } = input;

  const stopMode: SpawnedServerStopMode =
    platform === 'win32' && singleFile !== undefined ? 'parent-ipc' : 'signal';
  const file = resolveDetachedNodeExecutable(platform, isPackaged, parentExecPath);

  const brainRoot = brainDir ?? contentDir;
  const args = [
    '--max-old-space-size=16384',
    bundleCliMjsPath,
    'start',
    '--react-shell-dist-dir',
    reactShellDistDir,
    ...(singleFile !== undefined
      ? [
          '--single-file',
          singleFile,
          '--brain-dir',
          brainRoot,
          '--owns-brain-dir',
          '--idle-shutdown',
          `${SINGLE_FILE_IDLE_SHUTDOWN_MS / 1000}s`,
        ]
      : []),
    ...(terminalAuthAvailable === true ? [TERMINAL_AUTH_ARG] : []),
    ...(devPageOrigin === undefined ? [] : [DEV_PAGE_ORIGIN_ARG, devPageOrigin]),
    ...(reimportMissingDatabase === true ? [REIMPORT_ARG] : []),
  ];

  const opts: SpawnOptions = {
    env: {
      ...enrichedSpawnEnv(platform, withoutAppCrashHandler(env)),
      ELECTRON_RUN_AS_NODE: '1',
      OK_LOCK_KIND: 'interactive',
      ...(sqliteNativeRoot === undefined ? {} : { OK_SQLITE_NATIVE_ROOT: sqliteNativeRoot }),
    },
    detached: true,
    stdio:
      stopMode === 'parent-ipc'
        ? ['ignore', 'ignore', spawnErrorLogFd, 'ipc']
        : ['ignore', 'ignore', spawnErrorLogFd],
    cwd: stopMode === 'parent-ipc' ? win32.dirname(brainRoot) : brainRoot,
    /*
     * UPSTREAM(nodejs/node#21825): Node ignores `windowsHide` under
     * `detached: true`. Kept for every-spawn consistency; the spawned binary is
     * Electron (GUI subsystem), so no console window appears either way.
     */
    windowsHide: true,
  };

  return { file, args, opts, stopMode };
}
