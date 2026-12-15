import { TERMINAL_CLI_IDS, TERMINAL_CLIS, type TerminalCli } from '@inkeep/openknowledge-core';
import type { ClaudeReadiness, CliReadiness } from '../shared/bridge-contract.ts';
import { interactiveShellArgs } from '../shared/terminal-shell.ts';
import { windowsWherePathArgs } from '../shared/windows-env.ts';
import { getLogger } from './desktop-logger.ts';

export type ClaudeOnPath = ClaudeReadiness['claude'];

export function cliProbeArgs(
  bin: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  return [...interactiveShellArgs(platform), '-c', `command -v ${bin}`];
}

export const CLAUDE_PROBE_ARGS: readonly string[] = cliProbeArgs('claude', process.platform);

export const PROBE_TIMEOUT_MS = 5000;

export interface ProbeChild {
  onExit(cb: (code: number | null) => void): void;
  onError(cb: (err: Error) => void): void;
  kill(): void;
  readonly spawnedArgs?: readonly string[];
}
export type ProbeSpawn = (file: string, args: readonly string[]) => ProbeChild;

export interface ProbeTimers {
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(token: unknown): void;
}

interface InjectedProbeSpec {
  readonly spawn: ProbeSpawn;
  readonly file: string;
  readonly args: readonly string[];
  readonly timers: ProbeTimers;
  readonly timeoutMs: number;
  readonly loggerName: string;
  readonly label: string;
  readonly attrs: Record<string, unknown>;
}

function runInjectedProbe(spec: InjectedProbeSpec): Promise<number | null> {
  const { spawn, file, args, timers, timeoutMs, loggerName, label, attrs } = spec;
  return new Promise<number | null>((resolve) => {
    function recordSettled(code: number | null, reason: Record<string, unknown> = {}): void {
      const outcome = interpretClaudeProbe(code);
      const log = getLogger(loggerName);
      const record = { ...attrs, ...reason, label, outcome, exitCode: code };
      const message = `${label} PATH probe settled`;
      if (outcome === 'unknown') log.warn(record, message);
      else log.info(record, message);
    }
    let child: ProbeChild;
    try {
      // oxlint-disable-next-line ok/require-windowshide-on-spawn -- injected probe seam; the production child_process adapter owns its spawn options
      child = spawn(file, args);
    } catch (err) {
      recordSettled(null, { err, failurePhase: 'spawn' });
      resolve(null);
      return;
    }
    let settled = false;
    const timer = timers.setTimer(() => {
      child.kill();
      finish(null, { timedOut: true, timeoutMs });
    }, timeoutMs);
    function finish(code: number | null, reason: Record<string, unknown> = {}): void {
      if (settled) return;
      settled = true;
      timers.clearTimer(timer);
      recordSettled(
        code,
        child.spawnedArgs === undefined ? reason : { spawnedArgs: child.spawnedArgs, ...reason },
      );
      resolve(code);
    }
    child.onError((err) => {
      finish(null, { err, failurePhase: 'onError' });
    });
    child.onExit((code) => finish(code));
  });
}

export function runLoginShellProbe(
  spawn: ProbeSpawn,
  shell: string,
  timers: ProbeTimers,
  timeoutMs: number = PROBE_TIMEOUT_MS,
  args: readonly string[] = CLAUDE_PROBE_ARGS,
): Promise<number | null> {
  return runInjectedProbe({
    spawn,
    file: shell,
    args,
    timers,
    timeoutMs,
    loggerName: 'interactive-shell-probe',
    label: 'interactive-shell',
    attrs: { shell, args },
  });
}

export function runWindowsPathProbe(
  spawn: ProbeSpawn,
  whereExe: string,
  bin: string,
  timers: ProbeTimers,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<number | null> {
  const args = windowsWherePathArgs(bin);
  return runInjectedProbe({
    spawn,
    file: whereExe,
    args,
    timers,
    timeoutMs,
    loggerName: 'windows-path-probe',
    label: 'where.exe',
    attrs: { bin, args },
  });
}

export function interpretClaudeProbe(code: number | null): ClaudeOnPath {
  if (code === null) return 'unknown';
  return code === 0 ? 'present' : 'not-found';
}

export interface ResolveClaudeReadinessDeps {
  probeClaude(): Promise<number | null>;
  isProjectMcpPreApprovable(): boolean;
  mcpServerName?: string;
}

export async function resolveClaudeReadiness(
  deps: ResolveClaudeReadinessDeps,
): Promise<ClaudeReadiness> {
  const code = await deps.probeClaude().catch((err) => {
    getLogger('claude-readiness').warn(
      { err },
      'claude PATH probe rejected; treating claude presence as unknown',
    );
    return null;
  });
  let mcpPreApprovable: boolean;
  try {
    mcpPreApprovable = deps.isProjectMcpPreApprovable();
  } catch (err) {
    getLogger('claude-readiness').warn(
      { err },
      'isProjectMcpPreApprovable threw; treating project MCP as not pre-approvable',
    );
    mcpPreApprovable = false;
  }
  return {
    claude: interpretClaudeProbe(code),
    mcpPreApprovable,
    ...(deps.mcpServerName === undefined ? {} : { mcpServerName: deps.mcpServerName }),
  };
}

export interface ResolveCliOnPathDeps {
  probe(): Promise<number | null>;
}

export async function resolveCliOnPath(deps: ResolveCliOnPathDeps): Promise<CliReadiness> {
  const code = await deps.probe().catch((err) => {
    getLogger('cli-readiness').warn(
      { err },
      'cli PATH probe rejected; treating cli presence as unknown',
    );
    return null;
  });
  return { onPath: interpretClaudeProbe(code) };
}

export interface ResolveCliInstalledMapDeps {
  probe(cli: TerminalCli): Promise<number | null>;
}

export async function resolveCliInstalledMap(
  deps: ResolveCliInstalledMapDeps,
): Promise<Partial<Record<TerminalCli, boolean>>> {
  const entries = await Promise.all(
    TERMINAL_CLI_IDS.map(async (cli) => {
      const { onPath } = await resolveCliOnPath({ probe: () => deps.probe(cli) });
      return [cli, onPath] as const;
    }),
  );
  const map: Partial<Record<TerminalCli, boolean>> = {};
  for (const [cli, onPath] of entries) {
    if (onPath !== 'unknown') map[cli] = onPath === 'present';
  }
  return map;
}

export interface ResolvePlatformCliInstalledMapDeps {
  readonly platform: NodeJS.Platform;
  readonly probePosix: (args: readonly string[]) => Promise<number | null>;
  readonly probeWindows: (bin: string) => Promise<number | null>;
}

export interface ProbePlatformCliOnPathDeps extends ResolvePlatformCliInstalledMapDeps {
  readonly bin: string;
}

export function probePlatformCliOnPath(deps: ProbePlatformCliOnPathDeps): Promise<number | null> {
  if (deps.platform === 'win32') return deps.probeWindows(deps.bin);
  return deps.probePosix(cliProbeArgs(deps.bin, deps.platform));
}

export function resolvePlatformCliInstalledMap(
  deps: ResolvePlatformCliInstalledMapDeps,
): Promise<Partial<Record<TerminalCli, boolean>>> {
  return resolveCliInstalledMap({
    probe: async (cli) => {
      const bin = TERMINAL_CLIS[cli].bin;
      return probePlatformCliOnPath({ ...deps, bin });
    },
  });
}
