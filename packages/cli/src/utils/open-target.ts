import type { spawn as NativeSpawn } from 'node:child_process';
import { win32 } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundWorkingDirectory } from './background-working-directory.ts';
import {
  type SpawnDetachedScrubbedAndWaitOptions,
  type SpawnDetachedScrubbedOutcome,
  spawnDetachedScrubbedAndWait,
} from './detached-spawn.ts';

export interface OpenTargetOptions {
  platform?: NodeJS.Platform;
  spawn?: typeof NativeSpawn;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  observeExitWithinSpawnBudget?: true;
  onExit?: SpawnDetachedScrubbedAndWaitOptions['onExit'];
  desktopBundlePath?: string;
}

interface OpenInvocation {
  command: string;
  args: readonly string[];
  startsGuiApp?: boolean;
  cwd?: string;
}

function isDesktopDeepLink(target: string): boolean {
  return Object.values(DESKTOP_PRODUCTS).some(({ protocolScheme }) =>
    target.startsWith(`${protocolScheme}://`),
  );
}

function resolveOpenInvocation(
  target: string,
  platform: NodeJS.Platform,
  desktopBundlePath?: string,
): OpenInvocation {
  if (desktopBundlePath && isDesktopDeepLink(target)) {
    const cwd = backgroundWorkingDirectory();
    return platform === 'darwin'
      ? { command: '/usr/bin/open', args: ['-a', desktopBundlePath, target], cwd }
      : { command: desktopBundlePath, args: [target], startsGuiApp: true, cwd };
  }
  if (platform === 'darwin') {
    return { command: '/usr/bin/open', args: [target] };
  }
  if (platform === 'win32') {
    if (target.startsWith('http://') || target.startsWith('https://')) {
      return { command: 'explorer.exe', args: [target] };
    }
    return {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', target],
      ...(win32.isAbsolute(target) ? { startsGuiApp: true } : {}),
    };
  }
  return { command: 'xdg-open', args: [target] };
}

export type OpenTargetFailure = Exclude<SpawnDetachedScrubbedOutcome, { ok: true }> & {
  launcher: string;
};

export type OpenTargetOutcome = { ok: true } | OpenTargetFailure;

export async function openTarget(
  target: string,
  options: OpenTargetOptions = {},
): Promise<OpenTargetOutcome> {
  const invocation = resolveOpenInvocation(
    target,
    options.platform ?? process.platform,
    options.desktopBundlePath,
  );
  const outcome = await spawnDetachedScrubbedAndWait(invocation.command, invocation.args, {
    spawn: options.spawn,
    cwd: invocation.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    observeExitWithinSpawnBudget: options.observeExitWithinSpawnBudget,
    onExit: options.onExit,
    startsGuiApp: invocation.startsGuiApp,
  });
  return outcome.ok ? outcome : { ...outcome, launcher: invocation.command };
}

export function openTargetFailureMessage(failure: OpenTargetFailure): string {
  const { launcher } = failure;
  switch (failure.reason) {
    case 'not-installed':
      return `${launcher} is not installed or cannot be executed`;
    case 'timeout':
      return `${launcher} did not start in time`;
    case 'spawn-error':
      return `${launcher} could not be started`;
    case 'launcher-exit':
      return failure.signal === null
        ? `${launcher} exited with code ${failure.exitCode}`
        : `${launcher} exited on signal ${failure.signal}`;
  }
}
