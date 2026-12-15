import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { win32 } from 'node:path';
import { OK_DESKTOP_TERMINAL_ENV, OK_HOSTED_AGENT_ENV } from '@inkeep/openknowledge-core';
import { withReceivedProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { getLogger } from './logger.ts';

function systemDirectory(): string {
  return process.platform === 'win32'
    ? win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
    : '/';
}

const PRODUCT_LAUNCH_MARKERS = [
  'ELECTRON_RUN_AS_NODE',
  'OK_LOCK_KIND',
  'OK_SINGLE_FILE_NO_OPEN',
  'OK_ELECTRON_PROTOCOL_HOST',
  'OK_RELEASE_VERSION',
  OK_DESKTOP_TERMINAL_ENV,
  OK_HOSTED_AGENT_ENV,
] as const;

function personAppEnv(): NodeJS.ProcessEnv {
  const env = withReceivedProgramLookup(process.env);
  for (const marker of PRODUCT_LAUNCH_MARKERS) delete env[marker];
  return env;
}

function personAppOptions(): SpawnOptions {
  return {
    detached: true,
    stdio: 'ignore',
    shell: false,
    cwd: systemDirectory(),
    env: personAppEnv(),
  };
}

export interface SpawnDetachedOptions {
  readonly windowsVerbatimArguments?: boolean;
}

export type SpawnDetachedOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-installed' | 'timeout' | 'spawn-error' };

function classifySpawnError(err: unknown): SpawnDetachedOutcome {
  const msg = err instanceof Error ? err.message : String(err);
  return /ENOENT|EACCES|EPERM/.test(msg)
    ? { ok: false, reason: 'not-installed' }
    : { ok: false, reason: 'spawn-error' };
}

export function spawnDetached(
  exec: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  options: SpawnDetachedOptions = {},
): Promise<SpawnDetachedOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (outcome: SpawnDetachedOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const timer = setTimeout(() => settle({ ok: false, reason: 'timeout' }), timeoutMs);
    try {
      const child = nodeSpawn(
        exec,
        [...args],
        withHiddenWindowsConsole({ ...personAppOptions(), ...options }),
      );
      child.once('error', (err) => {
        clearTimeout(timer);
        settle(classifySpawnError(err));
      });
      child.once('spawn', () => {
        if (settled) return;
        try {
          child.unref();
        } catch {}
        clearTimeout(timer);
        settle({ ok: true });
      });
    } catch (err) {
      getLogger('spawn-detached').warn({ err }, 'synchronous spawn throw');
      clearTimeout(timer);
      settle(classifySpawnError(err));
    }
  });
}
