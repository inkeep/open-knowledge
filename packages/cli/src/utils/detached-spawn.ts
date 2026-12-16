import {
  type ChildProcess,
  type spawn as NativeSpawn,
  spawn as nativeSpawn,
} from 'node:child_process';
import { withReceivedProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { withHiddenWindowsConsole } from '@inkeep/openknowledge-server/cli-support';
import { withoutOwnRelease } from './own-release-env.ts';

function scrubElectronRunAsNode(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  delete next.ELECTRON_RUN_AS_NODE;
  return next;
}

export interface SpawnDetachedScrubbedOptions {
  spawn?: typeof NativeSpawn;
  env?: NodeJS.ProcessEnv;
  startsGuiApp?: boolean;
  cwd?: string;
}

export interface SpawnDetachedScrubbedAndWaitOptions extends SpawnDetachedScrubbedOptions {
  timeoutMs?: number;
  observeExitWithinSpawnBudget?: true;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export type SpawnDetachedScrubbedOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-installed' | 'timeout' | 'spawn-error' }
  | { ok: false; reason: 'launcher-exit'; exitCode: number | null; signal: NodeJS.Signals | null };

function classifySpawnError(err: unknown): SpawnDetachedScrubbedOutcome {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM'
    ? { ok: false, reason: 'not-installed' }
    : { ok: false, reason: 'spawn-error' };
}

function detachedSpawnOptions(
  env: NodeJS.ProcessEnv,
  startsGuiApp = false,
): Parameters<typeof nativeSpawn>[2] {
  const options = {
    detached: true,
    stdio: 'ignore' as const,
    shell: false,
    env: withReceivedProgramLookup(withoutOwnRelease(scrubElectronRunAsNode(env))),
  };
  // UPSTREAM(electron/electron#15467): windowsHide passes SW_HIDE to a GUI app, which starts its first window hidden
  return startsGuiApp ? { ...options, windowsHide: false } : withHiddenWindowsConsole(options);
}

export function spawnDetachedScrubbed(
  command: string,
  args: readonly string[],
  opts: SpawnDetachedScrubbedOptions = {},
): ChildProcess {
  const spawnFn = opts.spawn ?? nativeSpawn;
  const child = spawnFn(command, [...args], {
    ...detachedSpawnOptions(opts.env ?? process.env, opts.startsGuiApp),
    cwd: opts.cwd,
  });
  child.unref();
  return child;
}

export function spawnDetachedScrubbedAndWait(
  command: string,
  args: readonly string[],
  opts: SpawnDetachedScrubbedAndWaitOptions = {},
): Promise<SpawnDetachedScrubbedOutcome> {
  const spawnFn = opts.spawn ?? nativeSpawn;
  const timeoutMs = opts.timeoutMs ?? 2_000;

  return new Promise((resolve) => {
    let settled = false;
    let spawned = false;
    const settle = (outcome: SpawnDetachedScrubbedOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const timer = setTimeout(
      () => settle(spawned ? { ok: true } : { ok: false, reason: 'timeout' }),
      timeoutMs,
    );

    try {
      const child = spawnFn(command, [...args], {
        ...detachedSpawnOptions(opts.env ?? process.env, opts.startsGuiApp),
        cwd: opts.cwd,
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        settle(classifySpawnError(err));
      });
      child.once('spawn', () => {
        spawned = true;
        if (opts.observeExitWithinSpawnBudget !== true) {
          clearTimeout(timer);
          settle({ ok: true });
        }
      });
      if (opts.observeExitWithinSpawnBudget === true || opts.onExit !== undefined)
        child.once('exit', (code, signal) => {
          if (opts.observeExitWithinSpawnBudget === true) {
            clearTimeout(timer);
            settle(
              code === 0 && signal === null
                ? { ok: true }
                : { ok: false, reason: 'launcher-exit', exitCode: code, signal },
            );
          }
          opts.onExit?.(code, signal);
        });
      try {
        child.unref();
      } catch {}
    } catch (err) {
      clearTimeout(timer);
      settle(classifySpawnError(err));
    }
  });
}
