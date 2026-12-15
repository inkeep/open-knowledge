import { cshLoginProbeArgs } from '@inkeep/openknowledge-core/handoff';
import { defaultSpawn } from './path-install.ts';

export interface ShellEnvLogger {
  event: (payload: Record<string, unknown> & { event: string }) => void;
}

const DEFAULT_LOGGER: ShellEnvLogger = {
  event: (payload) => console.info('[shell-env]', payload),
};

const MARK = '<<OK-AUTH-SOCK>>';

export type LoginShellRead =
  | { readonly ok: true; readonly shell: string; readonly value: string }
  | { readonly ok: false; readonly shell: string; readonly details: Record<string, unknown> };

export interface ReadLoginShellValueOpts {
  env?: Record<string, string | undefined>;
  platform?: string;
  spawn?: typeof defaultSpawn;
  timeoutMs: number;
}

function cshReadVariableCommand(variable: string, mark: string): string {
  return [
    'set ok_login_value = ""',
    `if ( $?${variable} ) then`,
    `set ok_login_value = "$${variable}"`,
    'endif',
    `printf %s "${mark}"`,
    'printf %s "$ok_login_value"',
    `printf %s "${mark}"`,
  ].join('\n');
}

export async function readLoginShellValue(
  variable: string,
  mark: string,
  opts: ReadLoginShellValueOpts,
): Promise<LoginShellRead> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const shell = env.SHELL ?? (platform === 'linux' ? '/bin/bash' : '/bin/zsh');
  const spawn = opts.spawn ?? defaultSpawn;
  try {
    const args = cshLoginProbeArgs(
      shell,
      'interactive-login',
      cshReadVariableCommand(variable, mark),
    ) ?? ['-ilc', `printf %s "${mark}$${variable}${mark}"`];
    // oxlint-disable-next-line ok/require-windowshide-on-spawn -- injected command-runner seam; defaultSpawn owns child_process options
    const result = await spawn(shell, args, {
      timeoutMs: opts.timeoutMs,
      env,
    });
    const first = result.stdout.indexOf(mark);
    const last = result.stdout.lastIndexOf(mark);
    const marked = first !== -1 && last > first;
    if (marked && (result.code === 0 || result.timedOut)) {
      return { ok: true, shell, value: result.stdout.slice(first + mark.length, last).trim() };
    }
    if (result.code !== 0 || result.timedOut) {
      return {
        ok: false,
        shell,
        details: {
          code: result.code,
          timedOut: result.timedOut ?? false,
          stderr: result.stderr.slice(0, 300),
        },
      };
    }
    return {
      ok: false,
      shell,
      details: { reason: 'marker-missing', stdout: result.stdout.slice(0, 300) },
    };
  } catch (err) {
    return {
      ok: false,
      shell,
      details: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

export interface HarvestShellAuthSockOpts {
  env?: Record<string, string | undefined>;
  platform?: string;
  spawn?: typeof defaultSpawn;
  logger?: ShellEnvLogger;
  timeoutMs?: number;
}

export async function harvestShellAuthSock(
  opts: HarvestShellAuthSockOpts = {},
): Promise<string | null> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') return null;
  const read = await readLoginShellValue('SSH_AUTH_SOCK', MARK, {
    env: opts.env,
    platform,
    spawn: opts.spawn,
    timeoutMs: opts.timeoutMs ?? 2000,
  });
  if (!read.ok) {
    (opts.logger ?? DEFAULT_LOGGER).event({
      event: 'shell-authsock-harvest-failed',
      shell: read.shell,
      ...read.details,
    });
    return null;
  }
  return read.value === '' ? null : read.value;
}

export function applyHarvestedAuthSock(
  env: Record<string, string | undefined>,
  harvested: string | null,
  logger: ShellEnvLogger = DEFAULT_LOGGER,
): boolean {
  if (harvested === null || harvested === '' || harvested === env.SSH_AUTH_SOCK) {
    return false;
  }
  const previous = env.SSH_AUTH_SOCK ?? null;
  env.SSH_AUTH_SOCK = harvested;
  logger.event({ event: 'shell-authsock-harvested', from: previous, to: harvested });
  return true;
}
