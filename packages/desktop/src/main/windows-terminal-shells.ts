import type { OkWindowsTerminalShellsResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { WINDOWS_TERMINAL_SHELLS } from '@inkeep/openknowledge-core/settings';
import { windowsWhereExe } from '../shared/windows-env.ts';
import {
  detectWindowsShell,
  WINDOWS_SHELL_PATH_LOOKUPS,
  type WindowsShellPathLookup,
} from '../shared/windows-shells.ts';
import {
  defaultListDirectory,
  windowsShellExistsReportingOncePerCode,
} from '../utility/shell-resolution.ts';
import type { ProbeTimers } from './claude-readiness.ts';
import { getLogger } from './desktop-logger.ts';
import { realProbeTimers } from './probe-spawn.ts';
import {
  lookUpOnWindowsPath,
  type PathLookupAnswer,
  type PathLookupSpawn,
  spawnPathLookup,
} from './windows-path-lookup.ts';

type WindowsEnv = Record<string, string | undefined>;

export interface ListWindowsTerminalShellsDeps {
  readonly platform: NodeJS.Platform;
  readonly env: WindowsEnv;
  readonly spawnWhere: PathLookupSpawn;
  readonly timers: ProbeTimers;
  readonly shellExists: (path: string) => boolean;
  readonly listDirectory: (path: string) => readonly string[];
}

export async function listWindowsTerminalShells(
  deps: ListWindowsTerminalShellsDeps,
): Promise<OkWindowsTerminalShellsResult> {
  if (deps.platform !== 'win32') return { shells: [] };
  const whereExe = windowsWhereExe(deps.env);
  const answers = await Promise.all(
    WINDOWS_SHELL_PATH_LOOKUPS.map(
      async (command) =>
        [
          command,
          await lookUpOnWindowsPath(deps.spawnWhere, whereExe, command, deps.timers),
        ] as const,
    ),
  );
  const onPath = new Map<WindowsShellPathLookup, PathLookupAnswer>(answers);
  return {
    shells: WINDOWS_TERMINAL_SHELLS.map((shell) => {
      let unanswered = false;
      const detected = detectWindowsShell(shell, deps.env, {
        shellExists: deps.shellExists,
        listDirectory: deps.listDirectory,
        pathProbe: (command) => {
          const answer = onPath.get(command);
          if (answer?.kind === 'answered') return answer.path;
          unanswered = true;
          return null;
        },
      });
      const status = detected !== null ? 'found' : unanswered ? 'unknown' : 'not-found';
      return { shell, status };
    }),
  };
}

export function listWindowsTerminalShellsOnThisComputer(): Promise<OkWindowsTerminalShellsResult> {
  return listWindowsTerminalShells({
    platform: process.platform,
    env: process.env,
    spawnWhere: (file, args) => spawnPathLookup(file, args, process.env),
    timers: realProbeTimers,
    shellExists: windowsShellExistsReportingOncePerCode({
      warn: (entry) =>
        getLogger('windows-terminal-shells').warn(
          entry,
          'could not check a Windows terminal shell location',
        ),
    }),
    listDirectory: defaultListDirectory,
  });
}
