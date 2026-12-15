import { win32 } from 'node:path';
import type { ProbeAnswer } from '@inkeep/openknowledge-core';
import { cshLoginProbeArgs } from '@inkeep/openknowledge-core/handoff';
import type { CliReachability } from '../shared/ipc-channels.ts';
import { getWindowsEnvValue } from '../shared/windows-env.ts';
import { runLoginShellProbe, runWindowsPathProbe } from './claude-readiness.ts';
import { getLogger } from './desktop-logger.ts';
import { classifyInstallShape } from './install-shape.ts';
import { isTerminalCommandOn, PATH_INSTALL_COMMAND_NAME } from './path-install.ts';
import { realProbeTimers, spawnProbeChild } from './probe-spawn.ts';

export interface CliReachabilityDeps {
  readonly platform: NodeJS.Platform;
  readonly appImage: boolean;
  readonly command: string;
  readonly shell?: string;
  readonly terminalCommandOn: () => boolean;
  readonly probeShell: (args: readonly string[]) => Promise<number | null>;
  readonly probeWindowsPath: (bin: string) => Promise<number | null>;
}

const FIND_EXECUTABLE =
  'for dir do test -n "$dir" || dir=.; file="$dir/$0"; test -f "$file" && test -x "$file" && exit 0; done; exit 1';

function reachabilityFromExitCodes(codes: readonly (number | null)[]): CliReachability {
  if (codes.some((code) => code !== null && code !== 0)) return 'not-reachable';
  return codes.includes(null) ? 'indeterminate' : 'reachable';
}

export async function resolveCliReachability(deps: CliReachabilityDeps): Promise<CliReachability> {
  const log = getLogger('cli-reachability');
  if (deps.platform === 'win32') {
    const code = await deps.probeWindowsPath(deps.command);
    const outcome = reachabilityFromExitCodes([code]);
    log.info({ platform: deps.platform, outcome, where: code }, 'CLI reachability settled');
    return outcome;
  }
  if (deps.appImage) {
    log.info(
      { platform: deps.platform, outcome: 'not-reachable', appImage: true },
      'CLI reachability settled',
    );
    return 'not-reachable';
  }
  if (!deps.terminalCommandOn()) {
    log.info(
      { platform: deps.platform, outcome: 'not-reachable', terminalCommandOn: false },
      'CLI reachability settled',
    );
    return 'not-reachable';
  }
  const command = `command -v ${deps.command}`;
  const cshCommand = `'/bin/sh' -c '${FIND_EXECUTABLE}' '${deps.command}' $path:q`;
  const cshLogin =
    deps.shell === undefined ? undefined : cshLoginProbeArgs(deps.shell, 'login', cshCommand);
  const codes = await Promise.all([
    deps.probeShell(cshLogin ?? ['-l', '-c', command]),
    deps.probeShell(['-i', '-c', cshLogin ? cshCommand : command]),
  ]);
  const outcome = reachabilityFromExitCodes(codes);
  log.info(
    { platform: deps.platform, outcome, loginShell: codes[0], interactiveShell: codes[1] },
    'CLI reachability settled',
  );
  return outcome;
}

export function cliRouteEvidence(
  reachability: () => Promise<CliReachability>,
): () => Promise<ProbeAnswer> {
  let settled: Promise<CliReachability> | undefined;
  return async () => {
    settled ??= reachability();
    switch (await settled) {
      case 'reachable':
        return { state: 'satisfied', strictness: ['command_functional'] };
      case 'not-reachable':
        return { state: 'absent' };
      case 'indeterminate':
        return null;
    }
  };
}

export interface SharedCliReachability {
  read(): Promise<CliReachability>;
  invalidate(): void;
}

export function shareCliReachability(
  probe: () => Promise<CliReachability>,
  ttlMs: number,
  now: () => number = Date.now,
): SharedCliReachability {
  let cached: { at: number; pending: boolean; readonly value: Promise<CliReachability> } | null =
    null;
  return {
    read() {
      const at = now();
      if (cached !== null && (cached.pending || at - cached.at < ttlMs)) return cached.value;
      const entry = {
        at,
        pending: true,
        value: probe().then(
          (outcome) => {
            entry.pending = false;
            entry.at = now();
            if (outcome === 'indeterminate' && cached === entry) cached = null;
            return outcome;
          },
          (err: unknown) => {
            if (cached === entry) cached = null;
            throw err;
          },
        ),
      };
      cached = entry;
      return entry.value;
    },
    invalidate() {
      cached = null;
    },
  };
}

const FRESH_SESSION_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const SESSION_IDENTITY_KEYS = ['USER', 'LOGNAME', 'LANG', 'TMPDIR'] as const;

function freshShellEnv(
  env: Record<string, string | undefined>,
  home: string,
  shell: string,
): Record<string, string> {
  const identity: Record<string, string> = {};
  for (const key of SESSION_IDENTITY_KEYS) {
    const value = env[key];
    if (value !== undefined) identity[key] = value;
  }
  return { ...identity, HOME: home, SHELL: shell, PATH: FRESH_SESSION_PATH };
}

function definedEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

export interface ProbeCliReachabilityOpts {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: Record<string, string | undefined>;
  readonly shell: string;
  readonly executablePath: string;
}

export function probeCliReachability(opts: ProbeCliReachabilityOpts): Promise<CliReachability> {
  const { platform, home, env, shell, executablePath } = opts;
  const shellEnv = freshShellEnv(env, home, shell);
  const windowsEnv = definedEnv(env);
  return resolveCliReachability({
    platform,
    shell,
    appImage: classifyInstallShape(platform, executablePath, env).kind === 'appimage',
    command: PATH_INSTALL_COMMAND_NAME,
    terminalCommandOn: () => isTerminalCommandOn({ home, env, platform }),
    probeShell: (args) =>
      runLoginShellProbe(
        (file, spawnArgs) => spawnProbeChild(file, spawnArgs, shellEnv, platform),
        shell,
        realProbeTimers,
        undefined,
        args,
      ),
    probeWindowsPath: (bin) =>
      runWindowsPathProbe(
        (file, spawnArgs) => spawnProbeChild(file, spawnArgs, windowsEnv, platform),
        win32.join(getWindowsEnvValue(env, 'SystemRoot') ?? 'C:\\Windows', 'System32', 'where.exe'),
        bin,
        realProbeTimers,
      ),
  });
}
