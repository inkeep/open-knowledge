import { basename } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  composeWindowsShellLaunchArgs,
  isTerminalLaunchEnvName,
  isWindowsTerminalShell,
  launchWithoutSupportFile,
  OK_DESKTOP_TERMINAL_ENV,
  resolveWindowsShellFamily,
  shellCommandFamily,
  shellSingleQuote,
  TERMINAL_SETTINGS_REL_RE,
  type TerminalLaunchCommand,
  type TerminalShellFamily,
  terminalLaunchEnvSlots,
  WindowsShellLaunchError,
  type WindowsShellLaunchFailureReason,
  type WindowsTerminalShell,
} from '@inkeep/openknowledge-core';
import { CLOUD_SIGN_IN_FILE_ENV } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  isProgramLookupSwitch,
  withReceivedProgramLookup,
} from '@inkeep/openknowledge-core/util/windows-program-lookup';
import {
  type BrainPin,
  isBrainPin,
  launchWithoutBrainPin,
  withBrainPin,
} from '../shared/brain-pin.ts';
import type { TerminalSupportFileNoticeReason } from '../shared/bridge-contract.ts';
import type { DesktopVariantName } from '../shared/desktop-variant.ts';
import {
  composeOkChildEnv,
  hasNoResolvableOkHome,
  okChildEnvOptions,
  okManagedBinDirs,
  okPackagedCliBinDir,
} from '../shared/ok-child-env.ts';
import { type PtyPhaseTrace, takeUtilityPtyPhaseTrace } from '../shared/pty-phase-trace.ts';
import {
  commandWithManagedPath,
  isCshFamilyShell,
  posixScriptLaunch,
  quoteShellArg,
  shellCommandArgs,
  shellSessionArgs,
} from '../shared/terminal-shell.ts';
import { prepareTerminalStartup, type TerminalStartup } from '../shared/terminal-startup.ts';
import { programWindowsShellCanRun, windowsPathKey } from '../shared/windows-env.ts';
import { gitBashBesideGitOnPath } from '../shared/windows-shells.ts';
import { type ReadPtyCwds, readPtyCwds } from './pty-cwd.ts';
import {
  defaultWindowsFirstOnPath,
  defaultWindowsPathProbe,
  resolveShellWithDetails,
  type ShellResolution,
  type ShellResolutionRung,
  windowsShellExistsReportingOncePerCode,
} from './shell-resolution.ts';
import {
  materializeSupportFileSync,
  TERMINAL_SUPPORT_FILE_ESCAPE_CODE,
} from './support-file-write.ts';

export {
  type ResolveShellOptions,
  resolveShell,
  resolveShellWithDetails,
  type ShellResolution,
  type ShellResolutionRung,
} from './shell-resolution.ts';

const utilityPhaseTrace = takeUtilityPtyPhaseTrace();
utilityPhaseTrace?.mark('module-entry', 'point', {
  processUptimeMs: Math.round(process.uptime() * 1000),
  nodeStartMs: performance.nodeTiming.nodeStart,
});

const KILL_ESCALATE_MS = 250;

export interface PtyCreateMessage {
  type: 'create';
  ptyId: string;
  cwd: string;
  cols: number;
  rows: number;
  windowsShell?: WindowsTerminalShell;
  launchCommand?: string | TerminalLaunchCommand;
  brainPin?: BrainPin;
  binDirs?: readonly string[];
  codexCommand?: string;
  signInFile?: string;
}
interface PtyInputMessage {
  type: 'input';
  ptyId: string;
  data: string;
}
interface PtyResizeMessage {
  type: 'resize';
  ptyId: string;
  cols: number;
  rows: number;
}
interface PtyKillMessage {
  type: 'kill';
  ptyId: string;
}
interface PtyPauseMessage {
  type: 'pause';
  ptyId: string;
}
interface PtyResumeMessage {
  type: 'resume';
  ptyId: string;
}
interface PtyShutdownMessage {
  type: 'shutdown';
}
export type PtyHostIncomingMessage =
  | PtyCreateMessage
  | PtyInputMessage
  | PtyResizeMessage
  | PtyKillMessage
  | PtyPauseMessage
  | PtyResumeMessage
  | PtyShutdownMessage;

interface PtyDataMessage {
  type: 'data';
  ptyId: string;
  data: string;
}
interface PtyExitMessage {
  type: 'exit';
  ptyId: string;
  exitCode: number | undefined;
  signal: number | null;
}
type PtySpawnErrorMessage =
  | {
      type: 'spawn-error';
      ptyId: string;
      message: string;
      launchFailure?: undefined;
      shellNeverAttached?: undefined;
    }
  | {
      type: 'spawn-error';
      ptyId: string;
      message?: undefined;
      launchFailure: WindowsShellLaunchFailureReason;
      shellNeverAttached?: undefined;
    }
  | {
      type: 'spawn-error';
      ptyId: string;
      message?: undefined;
      launchFailure?: undefined;
      shellNeverAttached: true;
      exitCode: number | undefined;
    };
type PtyShellNoticeMessage =
  | {
      type: 'shell-notice';
      ptyId: string;
      notice: 'shell-resolved';
      shellFamily: TerminalShellFamily;
    }
  | {
      type: 'shell-notice';
      ptyId: string;
      notice: 'support-file-degraded';
      reason: TerminalSupportFileNoticeReason;
    }
  | {
      type: 'shell-notice';
      ptyId: string;
      notice: 'chosen-shell-unavailable';
      chosenShell: WindowsTerminalShell;
    };
interface PtyShutdownStateMessage {
  type: 'shutdown-state';
  ptyId: string;
  cwd?: string;
  programRunning?: boolean;
}
export type PtyHostOutgoingMessage =
  | PtyDataMessage
  | PtyExitMessage
  | PtySpawnErrorMessage
  | PtyShellNoticeMessage
  | PtyShutdownStateMessage;

export interface PtyProcessLike {
  readonly pid: number;
  readonly process?: string;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode: number | undefined; signal?: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
}

export interface PtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
  encoding?: 'utf8';
  useConptyDll?: boolean;
}
export type SpawnPty = (
  file: string,
  args: string[] | string,
  options: PtySpawnOptions,
) => PtyProcessLike;

interface PtyHostParentPort {
  on(event: 'message', handler: (event: { data: unknown }) => void): void;
  postMessage(value: PtyHostOutgoingMessage): void;
}

export function installPtyImportFailureReply(
  parentPort: PtyHostParentPort,
  error: unknown,
  logger?: { warn(data: Record<string, unknown>, message: string): void },
): void {
  const message = error instanceof Error ? error.message : String(error);
  logger?.warn({ event: 'pty-host-import-failed', error: message }, 'node-pty import failed');
  parentPort.on('message', (event) => {
    const msg = asIncomingMessage(event.data);
    if (msg?.type === 'create') {
      parentPort.postMessage({ type: 'spawn-error', ptyId: msg.ptyId, message });
    }
  });
}

export type PtyStartupBackend = 'bundled' | 'inbox' | 'posix';
export type PtyStartupSnapshotReason =
  | 'failure'
  | 'before-cleanup'
  | 'before-replacement'
  | 'before-kill'
  | 'before-shutdown'
  | 'exit';

export type PtyOsUnavailableReason =
  | 'deadline'
  | 'no-budget'
  | 'unsupported-platform'
  | 'query-start-failed'
  | 'query-exited'
  | 'invalid-json'
  | 'invalid-shape'
  | 'output-limit'
  | 'owner-loss'
  | 'process-absent'
  | 'access-unavailable'
  | 'identity-changed'
  | 'worker-request-deadline'
  | 'worker-unavailable'
  | 'console-identity-unavailable';

export type PtyOsSection<T> =
  | { status: 'captured'; value: T }
  | { status: 'unavailable'; reason: PtyOsUnavailableReason };

export interface PtyOsThreadSample {
  id: number;
  state:
    | 'initialized'
    | 'ready'
    | 'running'
    | 'standby'
    | 'terminated'
    | 'wait'
    | 'transition'
    | 'unknown';
  waitReason:
    | 'executive'
    | 'free-page'
    | 'page-in'
    | 'pool-allocation'
    | 'execution-delay'
    | 'suspended'
    | 'user-request'
    | 'event-pair-high'
    | 'event-pair-low'
    | 'lpc-receive'
    | 'lpc-reply'
    | 'virtual-memory'
    | 'page-out'
    | 'unknown'
    | 'not-applicable';
}

export interface PtyOsProcessSample {
  pid: number;
  parentPid: number | null;
  createdAtMs: number;
  first: { userMs: number; kernelMs: number; threadCount: number };
  second: { userMs: number; kernelMs: number; threadCount: number };
  threads: PtyOsThreadSample[];
  omittedThreads: number;
}

export interface PtyOsMachineSample {
  atMs: number;
  logicalCpus: number;
  userMs: number;
  systemMs: number;
  idleMs: number;
  irqMs: number;
  niceMs: number;
}

export interface PtyOsObservation {
  version: 1;
  status: 'captured' | 'partial' | 'unavailable';
  reason: PtyOsUnavailableReason | null;
  requestedPid: number | null;
  targets: Array<{ requestedPid: number; shell: PtyOsSection<PtyOsProcessSample> }>;
  startedAtMs: number | null;
  completedAtMs: number | null;
  shell: PtyOsSection<PtyOsProcessSample>;
  machine: PtyOsSection<{ first: PtyOsMachineSample; second: PtyOsMachineSample }>;
  console: PtyOsSection<{
    association: 'candidate-parent-relation';
    candidateCount: number;
    candidates: PtyOsProcessSample[];
    unavailableCandidates: Array<{
      reason: 'process-absent' | 'access-unavailable' | 'identity-changed';
      count: number;
    }>;
    omittedCandidates: number;
  }>;
  worker: PtyOsSection<{
    nodeThreadId: number;
    requestedAtMs: number;
    repliedAtMs: number;
    userMs: number;
    systemMs: number;
  }>;
  helper: {
    requested: boolean;
    reason: 'deadline' | 'output-limit' | 'owner-loss' | null;
    delivery: 'not-attempted' | 'no-pid' | 'already-exited' | 'accepted' | 'rejected' | 'threw';
    exit:
      | 'not-observed'
      | 'observed-before-request'
      | 'observed-after-request'
      | 'cooperative-deadline'
      | 'cooperative-owner-loss';
    exitCode: number | null;
  };
}

export interface PtyStartupNativeSnapshot {
  shell: {
    pid: number | null;
    nativeExitObserved: boolean;
    exitCode: number | null;
    osState: 'unobserved' | PtyOsObservation['shell'];
  };
  console: {
    backend: PtyStartupBackend;
    connection: 'pending' | 'entered' | 'returned' | 'failed';
    outputConnectionDisposed: boolean;
    osState: 'unobserved' | PtyOsObservation['console'];
  };
  worker: {
    threadId: number;
    online: boolean;
    readyReceived: boolean;
    errorObserved: boolean;
    writerError: boolean;
    exitCode: number | null;
    osState: 'unobserved' | PtyOsObservation['worker'];
  };
  transport: {
    capture: 'installed' | 'missing';
    nativeBytes: number;
    workerSubmittedBytes: number;
    mainBytes: number;
    nativeConnected: boolean;
    forwardingConnected: boolean;
    nativeClosed: boolean;
    forwardingClosed: boolean;
    nativeError: boolean;
    forwardingError: boolean;
    mainDestroyed: boolean;
    mainConnecting: boolean;
    mainReadableLength: number;
    inputWritableLength: number;
  };
}

export type PtyStartupObservation =
  | { stage: 'worker-online' | 'worker-ready-received' | 'data-pipe-connected' | 'worker-error' }
  | { stage: 'native-connect-enter'; boundary: 'agent-complete-connection' }
  | { stage: 'native-connect-return'; shellPid: number | null }
  | { stage: 'native-connect-failed' }
  | { stage: 'native-shell-exit'; shellPid: number | null; exitCode: number }
  | { stage: 'worker-exit'; exitCode: number }
  | { stage: 'observer-unavailable'; reason: 'unsupported-node-pty-shape' }
  | {
      stage: 'os-snapshot';
      observation: PtyOsObservation;
      transport: PtyStartupNativeSnapshot['transport'] | null;
    };

type PtyStartupHostObservation =
  | PtyStartupObservation
  | { stage: 'lookup-start' }
  | {
      stage: 'lookup-complete';
      lookup: 'probe' | 'cache' | 'platform';
      rung: ShellResolutionRung;
    }
  | { stage: 'spawn-start' | 'spawn-return'; backend: PtyStartupBackend }
  | {
      stage: 'spawn-failed';
      backend: PtyStartupBackend;
      reason: 'spawn-error' | 'conpty-dll-unavailable';
    }
  | { stage: 'first-output'; currentSession: boolean }
  | { stage: 'first-forward' }
  | { stage: 'terminal-exit'; exitCode: number | undefined }
  | {
      stage: 'snapshot';
      reason: PtyStartupSnapshotReason;
      receivedBytes: number;
      forwardedBytes: number;
      publicPid: number | null;
      terminalExitObserved: boolean;
      native: PtyStartupNativeSnapshot | null;
    };

export interface PtyStartupSpawnContext {
  traceId: number;
  attempt: number;
  startedAt: number;
  backend: PtyStartupBackend;
  emit(observation: PtyStartupObservation): void;
}

export interface PtyStartupObservedProcess {
  pty: PtyProcessLike;
  snapshot?(): PtyStartupNativeSnapshot;
  dispose?(): void;
}

export interface PtyStartupTraceOptions {
  aroundSpawn?(
    next: () => PtyProcessLike,
    context: PtyStartupSpawnContext,
  ): PtyStartupObservedProcess;
}

let nextStartupTraceId = 0;

export interface SetupPtyHostDeps {
  phaseTrace?: PtyPhaseTrace;
  startupTrace?: PtyStartupTraceOptions;
  parentPort: PtyHostParentPort | null;
  spawn: SpawnPty;
  exitHost?: (code: number) => void;
  flushLogger?: () => void;
  shutdownMs?: number;
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (token: ReturnType<typeof setTimeout>) => void;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  variant?: DesktopVariantName;
  userInfoShell?: () => string | null;
  shellExists?: (path: string) => boolean;
  pathProbe?: (command: string, env: Record<string, string | undefined>) => string | null;
  firstOnPath?: (
    fileNames: readonly string[],
    env: Record<string, string | undefined>,
  ) => readonly (string | null)[];
  listDirectory?: (path: string) => readonly string[];
  cliBinDir?: string;
  materializeSupportFile?: (
    cwd: string,
    file: NonNullable<TerminalLaunchCommand['supportFile']>,
  ) => void;
  readCwds?: ReadPtyCwds;
  logger?: {
    warn: (o: Record<string, unknown>) => void;
    info?: (o: Record<string, unknown>) => void;
  };
}

function asIncomingMessage(raw: unknown): PtyHostIncomingMessage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.type !== 'string') return null;
  if (m.type === 'shutdown') return raw as PtyShutdownMessage;
  if (typeof m.ptyId !== 'string' || m.ptyId.length === 0) return null;
  switch (m.type) {
    case 'create': {
      const launch = m.launchCommand;
      const supportFile =
        typeof launch === 'object' && launch !== null
          ? (launch as Record<string, unknown>).supportFile
          : undefined;
      const supportFileValid =
        supportFile === undefined ||
        (typeof supportFile === 'object' &&
          supportFile !== null &&
          (supportFile as Record<string, unknown>).kind === 'claude-settings' &&
          typeof (supportFile as Record<string, unknown>).relativePath === 'string' &&
          TERMINAL_SETTINGS_REL_RE.test(
            (supportFile as Record<string, unknown>).relativePath as string,
          ) &&
          typeof (supportFile as Record<string, unknown>).contents === 'string' &&
          ((supportFile as Record<string, unknown>).contents as string).length <= 16_384 &&
          (launch as Record<string, unknown>).executable === 'claude');
      const launchEnv =
        typeof launch === 'object' && launch !== null
          ? (launch as Record<string, unknown>).env
          : undefined;
      const launchEnvValid =
        launchEnv === undefined ||
        (typeof launchEnv === 'object' &&
          launchEnv !== null &&
          !Array.isArray(launchEnv) &&
          Object.entries(launchEnv as Record<string, unknown>).every(
            ([key, value]) =>
              isTerminalLaunchEnvName(key) &&
              typeof value === 'string' &&
              !value.includes(String.fromCharCode(0)),
          ));
      const launchPathPrepend =
        typeof launch === 'object' && launch !== null
          ? (launch as Record<string, unknown>).pathPrepend
          : undefined;
      const launchPathPrependValid =
        launchPathPrepend === undefined ||
        (Array.isArray(launchPathPrepend) &&
          launchPathPrepend.every((dir) => typeof dir === 'string' && dir.length > 0));
      const launchValid =
        launch === undefined ||
        typeof launch === 'string' ||
        (typeof launch === 'object' &&
          launch !== null &&
          typeof (launch as Record<string, unknown>).executable === 'string' &&
          Array.isArray((launch as Record<string, unknown>).args) &&
          ((launch as Record<string, unknown>).args as unknown[]).every(
            (arg) => typeof arg === 'string',
          ) &&
          launchEnvValid &&
          launchPathPrependValid &&
          supportFileValid);
      const binDirsValid =
        m.binDirs === undefined ||
        (Array.isArray(m.binDirs) &&
          m.binDirs.every((dir) => typeof dir === 'string' && dir.length > 0));
      const codexCommandValid =
        m.codexCommand === undefined ||
        (typeof m.codexCommand === 'string' &&
          m.codexCommand.length > 0 &&
          !m.codexCommand.includes(String.fromCharCode(0)));
      const signInFileValid =
        m.signInFile === undefined ||
        (typeof m.signInFile === 'string' &&
          m.signInFile.length > 0 &&
          !m.signInFile.includes(String.fromCharCode(0)));
      return typeof m.cwd === 'string' &&
        typeof m.cols === 'number' &&
        typeof m.rows === 'number' &&
        (m.windowsShell === undefined || isWindowsTerminalShell(m.windowsShell)) &&
        launchValid &&
        binDirsValid &&
        codexCommandValid &&
        signInFileValid &&
        (m.brainPin === undefined || isBrainPin(m.brainPin))
        ? (raw as PtyHostIncomingMessage)
        : null;
    }
    case 'input':
      return typeof m.data === 'string' ? (raw as PtyHostIncomingMessage) : null;
    case 'resize':
      return typeof m.cols === 'number' && typeof m.rows === 'number'
        ? (raw as PtyHostIncomingMessage)
        : null;
    case 'kill':
    case 'pause':
    case 'resume':
      return raw as PtyHostIncomingMessage;
    default:
      return null;
  }
}

export interface PtyHostHandle {
  snapshotStartup?(): void;
  killActive(): void;
  shutdown(): void;
}

function windowsSessionArgs(shell: string): string[] {
  return resolveWindowsShellFamily(shell) === 'bash' ? ['--login', '-i'] : [];
}

interface ShellLaunchArgs {
  readonly args: string[] | string;
  readonly env: Readonly<Record<string, string>>;
}

function composeShellLaunchArgs(
  platform: NodeJS.Platform,
  shell: string,
  launchCommand: string | TerminalLaunchCommand | undefined,
  managedBinDirs: readonly string[],
  launchEnv: Readonly<Record<string, string>> = {},
): ShellLaunchArgs {
  if (platform === 'win32') {
    return {
      args:
        typeof launchCommand === 'object'
          ? composeWindowsShellLaunchArgs(shell, launchCommand, {
              receivedProgramLookup: Object.keys(launchEnv).some(isProgramLookupSwitch),
            })
          : windowsSessionArgs(shell),
      env: {},
    };
  }
  const sessionArgs = shellSessionArgs(platform, shell);
  const viaLaunchScript = isCshFamilyShell(shell);
  const scriptShell = viaLaunchScript ? '/bin/sh' : shell;
  const command =
    typeof launchCommand === 'object'
      ? composeStructuredLaunch(scriptShell, launchCommand)
      : launchCommand;
  if (typeof command !== 'string' || command.length === 0) {
    return { args: [...sessionArgs], env: {} };
  }
  const binDirs =
    typeof launchCommand === 'object'
      ? [...(launchCommand.pathPrepend ?? []), ...managedBinDirs]
      : managedBinDirs;
  const unsetStep =
    typeof launchCommand === 'object'
      ? unsetEnvStep(
          scriptShell,
          terminalLaunchEnvSlots(launchCommand.env).map(({ slot }) => slot),
        )
      : '';
  const script = commandWithManagedPath(
    scriptShell,
    `${command}; ${unsetStep}exec ${shellSingleQuote(shell)} ${sessionArgs.join(' ')}`,
    binDirs,
  );
  if (!viaLaunchScript) return { args: shellCommandArgs(platform, shell, script), env: {} };
  return posixScriptLaunch(platform, shell, script);
}

export function buildShellArgs(
  platform: NodeJS.Platform,
  shell: string,
  launchCommand: string | TerminalLaunchCommand | undefined,
  managedBinDirs: readonly string[],
): string[] | string {
  return composeShellLaunchArgs(platform, shell, launchCommand, managedBinDirs).args;
}

export function buildShellLaunch(
  platform: NodeJS.Platform,
  shell: string,
  launchCommand: string | TerminalLaunchCommand | undefined,
  managedBinDirs: readonly string[],
  env: Record<string, string>,
  options: { systemProfile?: string; codexCommand?: string } = {},
): TerminalStartup {
  const command =
    typeof launchCommand === 'object'
      ? composeStructuredLaunch(shell, launchCommand)
      : launchCommand;
  const launch = command
    ? commandWithManagedPath(
        shell,
        `${command}; ${
          typeof launchCommand === 'object'
            ? unsetEnvStep(
                shell,
                terminalLaunchEnvSlots(launchCommand.env).map(({ slot }) => slot),
              )
            : ''
        }:`,
        typeof launchCommand === 'object'
          ? [...(launchCommand.pathPrepend ?? []), ...managedBinDirs]
          : managedBinDirs,
      )
    : '';
  const launchEnv = buildLaunchEnv(platform, env, launchCommand);
  return (
    prepareTerminalStartup(platform, shell, launchEnv, managedBinDirs, launch, options) ??
    shellStartup(platform, shell, launchCommand, managedBinDirs, launchEnv)
  );
}

function shellStartup(
  platform: NodeJS.Platform,
  shell: string,
  launchCommand: string | TerminalLaunchCommand | undefined,
  managedBinDirs: readonly string[],
  launchEnv: Record<string, string>,
): TerminalStartup {
  const { args, env } = composeShellLaunchArgs(
    platform,
    shell,
    launchCommand,
    managedBinDirs,
    launchEnv,
  );
  return {
    args,
    env: { ...launchEnv, ...env },
    launchIsForegroundJob: true,
    dispose() {},
  };
}

function unsetEnvStep(shell: string, names: readonly string[]): string {
  if (names.length === 0) return '';
  return shellCommandFamily(shell) === 'fish'
    ? `set -e ${names.join(' ')}; `
    : `unset ${names.join(' ')}; `;
}

const BARE_COMMAND_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;

function composeStructuredLaunch(shell: string, launch: TerminalLaunchCommand): string {
  const executable = BARE_COMMAND_NAME_RE.test(launch.executable)
    ? launch.executable
    : quoteShellArg(shell, launch.executable);
  const command = [executable, ...launch.args.map((token) => quoteShellArg(shell, token))].join(
    ' ',
  );
  const slots = terminalLaunchEnvSlots(launch.env);
  if (slots.length === 0) return command;
  if (shellCommandFamily(shell) === 'fish') {
    const assigns = slots.map(({ name, slot }) => `set -lx ${name} "$${slot}"; `).join('');
    return `begin; ${assigns}${command}; end`;
  }
  const assigns = slots.map(({ name, slot }) => `${name}="$${slot}"`).join(' ');
  return `(export ${assigns}; exec ${command})`;
}

export function buildLaunchEnv(
  platform: NodeJS.Platform,
  shellEnv: Record<string, string>,
  launchCommand: string | TerminalLaunchCommand | undefined,
): Record<string, string> {
  if (typeof launchCommand !== 'object') return shellEnv;
  const env = { ...shellEnv };
  for (const { slot, value } of terminalLaunchEnvSlots(launchCommand.env)) env[slot] = value;
  const pathPrepend = launchCommand.pathPrepend ?? [];
  if (platform !== 'win32' || pathPrepend.length === 0) return env;
  const key = windowsPathKey(env);
  const existing = env[key];
  env[key] = [
    ...pathPrepend,
    ...(existing === undefined || existing === '' ? [] : [existing]),
  ].join(';');
  return env;
}

export function buildShellEnv(
  parentEnv: Record<string, string | undefined>,
  options: {
    platform?: NodeJS.Platform;
    cliBinDir?: string;
    variant?: DesktopVariantName;
    brainPin?: BrainPin;
    binDirs?: readonly string[];
    signInFile?: string;
    logger?: { warn: (data: Record<string, unknown>) => void };
  } = {},
): { env: Record<string, string>; managedBinDirs: readonly string[] } {
  const childOptions = {
    ...okChildEnvOptions(parentEnv, {
      platform: options.platform,
      cliBinDir: options.cliBinDir,
      variant: options.variant,
    }),
    leadingBinDirs: options.binDirs,
  };
  if (hasNoResolvableOkHome(childOptions)) {
    options.logger?.warn({ event: 'pty-host-no-ok-managed-home', platform: childOptions.platform });
  }
  const out = withReceivedProgramLookup(composeOkChildEnv(parentEnv, childOptions));
  delete out.OK_RELEASE_VERSION;
  out[OK_DESKTOP_TERMINAL_ENV] = '1';
  if (options.signInFile !== undefined) out[CLOUD_SIGN_IN_FILE_ENV] = options.signInFile;
  return {
    env: options.brainPin === undefined ? out : withBrainPin(out, options.brainPin),
    managedBinDirs: okManagedBinDirs(childOptions),
  };
}

const CONPTY_DLL_LOAD_ERROR_PREFIXES = {
  'Cannot find conpty.dll': 'not-found',
  'Failed to get conpty.node module handle': 'module-handle',
  'Failed to get conpty.node module file name': 'module-file-name',
  'Failed to load conpty.dll': 'load-failed',
} as const;

function conptyDllLoadFailureReason(
  error: unknown,
): (typeof CONPTY_DLL_LOAD_ERROR_PREFIXES)[keyof typeof CONPTY_DLL_LOAD_ERROR_PREFIXES] | null {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = Object.keys(CONPTY_DLL_LOAD_ERROR_PREFIXES).find((candidate) =>
    message.startsWith(candidate),
  ) as keyof typeof CONPTY_DLL_LOAD_ERROR_PREFIXES | undefined;
  return prefix === undefined ? null : CONPTY_DLL_LOAD_ERROR_PREFIXES[prefix];
}

function classifyNodePtyEnding(
  ptyId: string,
  pidAtExit: number,
  { exitCode, signal }: { exitCode: number | undefined; signal?: number },
): PtyExitMessage | Extract<PtySpawnErrorMessage, { shellNeverAttached: true }> {
  if (pidAtExit === 0) {
    return { type: 'spawn-error', ptyId, shellNeverAttached: true, exitCode };
  }
  return { type: 'exit', ptyId, exitCode, signal: signal ?? null };
}

const CSI = '\u001b[';
const CURSOR_POSITION_QUERY = `${CSI}6n`;
const CURSOR_POSITION_REPORT_PARAMETERS = /^\d+;\d+$/u;

function isCursorPositionReport(input: string): boolean {
  return (
    input.startsWith(CSI) &&
    input.endsWith('R') &&
    CURSOR_POSITION_REPORT_PARAMETERS.test(input.slice(CSI.length, -1))
  );
}

function trailingCursorPositionQueryPrefix(output: string): string {
  for (let length = CURSOR_POSITION_QUERY.length - 1; length > 0; length -= 1) {
    const prefix = CURSOR_POSITION_QUERY.slice(0, length);
    if (output.endsWith(prefix)) return prefix;
  }
  return '';
}

interface ConptyCursorSyncGate {
  observeResize(cols: number, rows: number): void;
  observeOutput(data: string): void;
  observeInput(data: string): 'admit' | 'withhold';
}

// UPSTREAM(node-pty@1.2.0-beta.15): its bundled ConPTY asks for the cursor position after a resize, asks again while the reply is late, and keeps one reply slot, so a surplus reply becomes an F3 key.
function createConptyCursorSyncGate(
  size: { cols: number; rows: number },
  onReplyWithheld: () => void,
): ConptyCursorSyncGate {
  let { cols, rows } = size;
  let syncPending = false;
  let unansweredQueries = 0;
  let replySlotArmed = false;
  let withheldReplyReported = false;
  let partialQuery = '';
  return {
    observeResize(nextCols, nextRows) {
      if (nextCols === cols && nextRows === rows) return;
      cols = nextCols;
      rows = nextRows;
      syncPending = true;
    },
    observeOutput(data) {
      const scanned = partialQuery + data;
      if (syncPending) {
        const queries = scanned.split(CURSOR_POSITION_QUERY).length - 1;
        if (queries > 0) {
          unansweredQueries += queries;
          replySlotArmed = true;
        }
      }
      partialQuery = trailingCursorPositionQueryPrefix(scanned);
    },
    observeInput(data) {
      if (unansweredQueries === 0 || !isCursorPositionReport(data)) return 'admit';
      unansweredQueries -= 1;
      if (replySlotArmed) {
        replySlotArmed = false;
        syncPending = false;
        withheldReplyReported = false;
        return 'admit';
      }
      if (!withheldReplyReported) {
        withheldReplyReported = true;
        onReplyWithheld();
      }
      return 'withhold';
    },
  };
}

function markStartupPhase(
  phaseTrace: PtyPhaseTrace,
  ptyId: string,
  attempt: number,
  observation: PtyStartupHostObservation,
): void {
  switch (observation.stage) {
    case 'lookup-start':
      phaseTrace.mark('shell-resolution', 'begin', { ptyId });
      return;
    case 'lookup-complete':
      phaseTrace.mark('shell-resolution', 'end', { ptyId, rung: observation.rung });
      return;
    case 'spawn-start':
      phaseTrace.mark('pty-spawn', 'begin', { ptyId, attempt, backend: observation.backend });
      return;
    case 'spawn-return':
      phaseTrace.mark('pty-spawn', 'end', { ptyId, attempt, backend: observation.backend });
      return;
    case 'spawn-failed':
      phaseTrace.mark('pty-spawn', 'error', { ptyId, attempt, backend: observation.backend });
      return;
    case 'first-output':
      phaseTrace.mark('pty-first-output', 'point', {
        ptyId,
        currentSession: observation.currentSession,
      });
      return;
    case 'first-forward':
      phaseTrace.mark('pty-first-forward', 'point', { ptyId });
      return;
    case 'terminal-exit':
      phaseTrace.mark('pty-exit', 'point', { ptyId, exitCode: observation.exitCode });
      return;
    case 'snapshot':
    case 'worker-online':
    case 'worker-ready-received':
    case 'data-pipe-connected':
    case 'worker-error':
    case 'native-connect-enter':
    case 'native-connect-return':
    case 'native-connect-failed':
    case 'native-shell-exit':
    case 'worker-exit':
    case 'observer-unavailable':
    case 'os-snapshot':
      return;
    default: {
      const _exhaustive: never = observation;
      void _exhaustive;
    }
  }
}

export function setupPtyHost(deps: SetupPtyHostDeps): PtyHostHandle {
  const env = deps.env ?? (process.env as Record<string, string | undefined>);
  const phaseTrace = deps.phaseTrace;
  const platform = deps.platform ?? process.platform;
  const sessions = new Map<string, PtyProcessLike>();
  const startupDisposers = new Map<PtyProcessLike, () => void>();

  function disposeStartup(pty: PtyProcessLike): void {
    startupDisposers.get(pty)?.();
    startupDisposers.delete(pty);
  }
  const startupTraces =
    deps.startupTrace || phaseTrace
      ? new WeakMap<
          PtyProcessLike,
          {
            emit(
              observation:
                | PtyStartupObservation
                | { stage: 'terminal-exit'; exitCode: number | undefined },
            ): void;
            snapshot(reason: PtyStartupSnapshotReason): void;
            receive(data: string, currentSession: boolean): void;
            forward(data: string): void;
            exited(): void;
            dispose(): void;
          }
        >()
      : undefined;

  function snapshot(pty: PtyProcessLike, reason: PtyStartupSnapshotReason): void {
    startupTraces?.get(pty)?.snapshot(reason);
  }

  const cursorSyncGates = new WeakMap<PtyProcessLike, ConptyCursorSyncGate>();
  const shellNames = new WeakMap<PtyProcessLike, string>();
  const shutdownMs = deps.shutdownMs ?? 1_500;
  const setHostTimer = deps.setTimer ?? setTimeout;
  const clearHostTimer = deps.clearTimer ?? clearTimeout;
  const materializeSupportFile = deps.materializeSupportFile ?? materializeSupportFileSync;
  const readCwds: ReadPtyCwds =
    deps.readCwds ?? ((pids) => readPtyCwds(platform, pids, deps.logger));
  const cachedWindowsPaths = new Map<string, string>();
  const killEscalateTokens = new Map<string, ReturnType<typeof setHostTimer>>();
  const closedWindowsConsoles = new WeakSet<PtyProcessLike>();

  function clearKillEscalate(ptyId: string): void {
    const token = killEscalateTokens.get(ptyId);
    if (token === undefined) return;
    killEscalateTokens.delete(ptyId);
    clearHostTimer(token);
  }

  function clearAllKillEscalates(): void {
    for (const token of killEscalateTokens.values()) clearHostTimer(token);
    killEscalateTokens.clear();
  }

  function probeWindowsShellPath(
    command: string,
    probeEnv: Record<string, string | undefined>,
    shellExists: (path: string) => boolean,
  ): { path: string | null; lookup: 'cache' | 'probe' } {
    const cached = cachedWindowsPaths.get(command);
    const stillServes = (answer: string): boolean =>
      command === 'git'
        ? gitBashBesideGitOnPath(answer, shellExists) !== null
        : shellExists(answer);
    if (cached !== undefined && stillServes(cached)) return { path: cached, lookup: 'cache' };
    cachedWindowsPaths.delete(command);
    const resolved = deps.pathProbe
      ? deps.pathProbe(command, probeEnv)
      : defaultWindowsPathProbe(command, probeEnv, deps.logger);
    if (resolved !== null) cachedWindowsPaths.set(command, resolved);
    return { path: resolved, lookup: 'probe' };
  }

  function post(message: PtyHostOutgoingMessage): void {
    deps.parentPort?.postMessage(message);
  }

  function safeKill(pty: PtyProcessLike, signal?: string): void {
    if (platform === 'win32') {
      if (closedWindowsConsoles.has(pty)) return;
      closedWindowsConsoles.add(pty);
    }
    try {
      if (signal === undefined || platform === 'win32') {
        pty.kill();
      } else {
        pty.kill(signal);
      }
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== 'ESRCH') {
        deps.logger?.warn({ event: 'pty-host-reap-failed', code: code ?? 'unknown' });
      }
    }
  }

  function handleCreate(message: PtyCreateMessage): void {
    const { ptyId } = message;
    const stale = sessions.get(ptyId);
    if (stale) {
      snapshot(stale, 'before-replacement');
      startupTraces?.get(stale)?.dispose();
      safeKill(stale);
      disposeStartup(stale);
      sessions.delete(ptyId);
    }
    const traceId = deps.startupTrace ? ++nextStartupTraceId : undefined;
    const startedAt =
      traceId === undefined ? undefined : performance.timeOrigin + performance.now();
    let attempt = 0;
    let sequence = 0;
    let lookup: 'probe' | 'cache' | 'platform' = 'platform';
    const emit =
      startedAt === undefined
        ? undefined
        : (observation: PtyStartupHostObservation, observedAttempt = attempt): void => {
            deps.logger?.info?.({
              event: 'pty-host-startup',
              traceId,
              attempt: observedAttempt,
              sequence: ++sequence,
              elapsedMs: performance.timeOrigin + performance.now() - startedAt,
              producer: 'host',
              ...observation,
            });
          };
    const observe =
      emit === undefined && phaseTrace === undefined
        ? undefined
        : (observation: PtyStartupHostObservation, observedAttempt = attempt): void => {
            emit?.(observation, observedAttempt);
            if (phaseTrace) markStartupPhase(phaseTrace, ptyId, observedAttempt, observation);
          };
    observe?.({ stage: 'lookup-start' });
    const windowsShellExists =
      deps.shellExists ?? windowsShellExistsReportingOncePerCode(deps.logger);
    let resolution: ShellResolution;
    try {
      resolution = resolveShellWithDetails(env, {
        platform,
        windowsShell: message.windowsShell,
        userInfoShell: deps.userInfoShell,
        shellExists: platform === 'win32' ? windowsShellExists : deps.shellExists,
        pathProbe:
          platform === 'win32'
            ? (command, probeEnv) => {
                const probed = probeWindowsShellPath(command, probeEnv, windowsShellExists);
                if (traceId !== undefined) lookup = probed.lookup;
                return probed.path;
              }
            : deps.pathProbe,
        listDirectory: deps.listDirectory,
        logger: deps.logger,
      });
    } catch (error) {
      phaseTrace?.mark('shell-resolution', 'error', { ptyId });
      throw error;
    }
    observe?.({ stage: 'lookup-complete', lookup, rung: resolution.rung });
    if (resolution.unavailableChoice !== undefined) {
      deps.logger?.warn({
        event: 'pty-host-chosen-shell-unavailable',
        platform,
        chosenShell: resolution.unavailableChoice,
        rung: resolution.rung,
      });
      post({
        type: 'shell-notice',
        ptyId,
        notice: 'chosen-shell-unavailable',
        chosenShell: resolution.unavailableChoice,
      });
    }
    deps.logger?.info?.({
      event: 'pty-host-shell-resolved',
      platform,
      rung: resolution.rung,
      windowsShell: platform === 'win32' ? (message.windowsShell ?? 'automatic') : undefined,
      ...(resolution.rejected === undefined ? {} : { rejectedRungs: resolution.rejected }),
      shellCommandFamily: platform === 'win32' ? undefined : shellCommandFamily(resolution.shell),
    });
    const shell = resolution.shell;
    const shellFamily =
      platform === 'win32' ? resolveWindowsShellFamily(shell) : shellCommandFamily(shell);
    if (shellFamily !== null) {
      post({ type: 'shell-notice', ptyId, notice: 'shell-resolved', shellFamily });
    }
    const { env: shellEnv, managedBinDirs } = buildShellEnv(env, {
      platform,
      cliBinDir: deps.cliBinDir,
      variant: deps.variant,
      brainPin: message.brainPin,
      binDirs: message.binDirs,
      signInFile: message.signInFile,
      logger: deps.logger,
    });
    let launchCommand = launchWithoutBrainPin(message.launchCommand);
    if (launchCommand !== message.launchCommand) {
      deps.logger?.warn({ event: 'pty-host-launch-brain-pin-dropped' });
    }
    if (
      platform === 'win32' &&
      typeof launchCommand === 'object' &&
      launchCommand.supportFile !== undefined
    ) {
      try {
        materializeSupportFile(message.cwd, launchCommand.supportFile);
      } catch (error) {
        deps.logger?.warn({
          event: 'pty-host-support-file-materialize-failed',
          kind: launchCommand.supportFile.kind,
          code: (error as { code?: string } | null)?.code ?? 'unknown',
        });
        post({
          type: 'shell-notice',
          ptyId,
          notice: 'support-file-degraded',
          reason:
            (error as { code?: string } | null)?.code === TERMINAL_SUPPORT_FILE_ESCAPE_CODE
              ? 'containment-refused'
              : 'write-failed',
        });
        launchCommand = launchWithoutSupportFile(launchCommand);
      }
    }
    if (platform === 'win32' && typeof launchCommand === 'object') {
      launchCommand = {
        ...launchCommand,
        executable: programWindowsShellCanRun(
          shell,
          launchCommand,
          buildLaunchEnv(platform, shellEnv, launchCommand),
          deps.firstOnPath ??
            ((fileNames, probeEnv) => defaultWindowsFirstOnPath(fileNames, probeEnv, deps.logger)),
        ),
      };
    }
    let startup: TerminalStartup;
    try {
      startup = buildShellLaunch(
        platform,
        shell,
        launchCommand,
        managedBinDirs,
        shellEnv,
        message.codexCommand === undefined ? {} : { codexCommand: message.codexCommand },
      );
    } catch (error) {
      const launchFailure = error instanceof WindowsShellLaunchError ? error.reason : null;
      deps.logger?.warn({
        event: 'pty-host-launch-compose-failed',
        platform,
        rung: resolution.rung,
        ...(launchFailure === null ? {} : { launchFailure }),
      });
      post(
        launchFailure === null
          ? {
              type: 'spawn-error',
              ptyId,
              message: error instanceof Error ? error.message : String(error),
            }
          : { type: 'spawn-error', ptyId, launchFailure },
      );
      return;
    }
    const spawnOptions: PtySpawnOptions = {
      name: 'xterm-256color',
      cols: message.cols,
      rows: message.rows,
      cwd: message.cwd,
      env: startup.env,
      ...(platform === 'win32' ? {} : { encoding: 'utf8' as const }),
    };
    let observation: PtyStartupObservedProcess | undefined;
    const spawnAttempt = (options: PtySpawnOptions): PtyProcessLike => {
      if (observe === undefined) return deps.spawn(shell, startup.args, options);
      attempt += 1;
      const backend: PtyStartupBackend =
        platform === 'win32' ? (options.useConptyDll ? 'bundled' : 'inbox') : 'posix';
      observe({ stage: 'spawn-start', backend });
      try {
        const next = () => deps.spawn(shell, startup.args, options);
        const observedAttempt = attempt;
        observation = (traceId === undefined || startedAt === undefined || emit === undefined
          ? undefined
          : deps.startupTrace?.aroundSpawn?.(next, {
              traceId,
              attempt,
              startedAt,
              backend,
              emit: (entry) => emit(entry, observedAttempt),
            })) ?? { pty: next() };
        observe({ stage: 'spawn-return', backend });
        return observation.pty;
      } catch (error) {
        observe({
          stage: 'spawn-failed',
          backend,
          reason:
            conptyDllLoadFailureReason(error) === null ? 'spawn-error' : 'conpty-dll-unavailable',
        });
        throw error;
      }
    };
    let pty: PtyProcessLike;
    try {
      pty = spawnAttempt({
        ...spawnOptions,
        ...(platform === 'win32' ? { useConptyDll: true } : {}),
      });
    } catch (err) {
      const conptyFailureReason = platform === 'win32' ? conptyDllLoadFailureReason(err) : null;
      if (conptyFailureReason !== null) {
        deps.logger?.warn({
          event: 'pty-host-conpty-dll-fallback',
          reason: conptyFailureReason,
        });
        try {
          pty = spawnAttempt({ ...spawnOptions, useConptyDll: false });
        } catch (fallbackErr) {
          startup.dispose();
          const fallbackMessage =
            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          post({ type: 'spawn-error', ptyId, message: fallbackMessage });
          return;
        }
      } else {
        startup.dispose();
        const spawnMessage = err instanceof Error ? err.message : String(err);
        post({ type: 'spawn-error', ptyId, message: spawnMessage });
        return;
      }
    }
    if (platform === 'win32') {
      cursorSyncGates.set(
        pty,
        createConptyCursorSyncGate({ cols: message.cols, rows: message.rows }, () =>
          deps.logger?.warn({ event: 'pty-host-cursor-report-dropped', ptyId }),
        ),
      );
    }
    if (observe !== undefined) {
      let receivedBytes = 0;
      let forwardedBytes = 0;
      let terminalExitObserved = false;
      let received = false;
      let forwarded = false;
      startupTraces?.set(pty, {
        emit: observe,
        snapshot(reason) {
          observe({
            stage: 'snapshot',
            reason,
            receivedBytes,
            forwardedBytes,
            publicPid: pty.pid > 0 ? pty.pid : null,
            terminalExitObserved,
            native: observation?.snapshot?.() ?? null,
          });
        },
        receive(data, currentSession) {
          receivedBytes += Buffer.byteLength(data);
          if (!received) {
            received = true;
            observe({ stage: 'first-output', currentSession });
          }
        },
        forward(data) {
          forwardedBytes += Buffer.byteLength(data);
          if (!forwarded) {
            forwarded = true;
            observe({ stage: 'first-forward' });
          }
        },
        exited() {
          terminalExitObserved = true;
        },
        dispose() {
          observation?.dispose?.();
        },
      });
    }
    sessions.set(ptyId, pty);
    if (launchCommand !== undefined && startup.launchIsForegroundJob)
      shellNames.set(pty, basename(shell));
    startupDisposers.set(pty, startup.dispose);
    pty.onData((data) => {
      startupTraces?.get(pty)?.receive(data, sessions.get(ptyId) === pty);
      if (sessions.get(ptyId) !== pty) return;
      cursorSyncGates.get(pty)?.observeOutput(data);
      post({ type: 'data', ptyId, data });
      startupTraces?.get(pty)?.forward(data);
    });
    pty.onExit((event) => {
      disposeStartup(pty);
      const trace = startupTraces?.get(pty);
      trace?.exited();
      trace?.emit({ stage: 'terminal-exit', exitCode: event.exitCode });
      trace?.snapshot('exit');
      trace?.dispose();
      clearKillEscalate(ptyId);
      if (sessions.get(ptyId) === pty) sessions.delete(ptyId);
      post(classifyNodePtyEnding(ptyId, pty.pid, event));
      if (shuttingDown && sessions.size === 0) finishShutdown();
    });
  }

  function handleInput(message: PtyInputMessage): void {
    const pty = sessions.get(message.ptyId);
    if (!pty) return;
    if (cursorSyncGates.get(pty)?.observeInput(message.data) === 'withhold') return;
    pty.write(message.data);
  }

  function handleResize(message: PtyResizeMessage): void {
    const pty = sessions.get(message.ptyId);
    if (!pty) return;
    cursorSyncGates.get(pty)?.observeResize(message.cols, message.rows);
    pty.resize(message.cols, message.rows);
  }

  function handleKill(message: PtyKillMessage): void {
    const pty = sessions.get(message.ptyId);
    if (!pty) return;
    const ptyId = message.ptyId;
    snapshot(pty, 'before-kill');
    safeKill(pty);
    if (sessions.get(ptyId) !== pty) return;
    clearKillEscalate(ptyId);
    const token = setHostTimer(() => {
      killEscalateTokens.delete(ptyId);
      if (sessions.get(ptyId) !== pty) return;
      safeKill(pty, 'SIGKILL');
    }, KILL_ESCALATE_MS);
    if (typeof token.unref === 'function') token.unref();
    killEscalateTokens.set(ptyId, token);
  }

  function handlePause(message: PtyPauseMessage): void {
    sessions.get(message.ptyId)?.pause();
  }

  function handleResume(message: PtyResumeMessage): void {
    sessions.get(message.ptyId)?.resume();
  }

  function killActiveSessions(): void {
    clearAllKillEscalates();
    for (const pty of sessions.values()) {
      snapshot(pty, 'before-cleanup');
      startupTraces?.get(pty)?.dispose();
      safeKill(pty);
      disposeStartup(pty);
    }
    sessions.clear();
  }

  let shuttingDown = false;
  let shutdownToken: ReturnType<typeof setTimeout> | null = null;
  let hostExited = false;

  function finishShutdown(): void {
    if (hostExited) return;
    hostExited = true;
    clearAllKillEscalates();
    if (shutdownToken !== null) {
      clearHostTimer(shutdownToken);
      shutdownToken = null;
    }
    for (const pty of sessions.values()) disposeStartup(pty);
    sessions.clear();
    deps.flushLogger?.();
    deps.exitHost?.(0);
  }

  function foregroundProgramRunning(pty: PtyProcessLike): boolean | undefined {
    const shellName = shellNames.get(pty);
    if (platform === 'win32' || shellName === undefined) return undefined;
    let foreground: string | undefined;
    try {
      foreground = pty.process;
    } catch (error) {
      deps.logger?.warn({
        event: 'pty-host-foreground-read-failed',
        code: (error as NodeJS.ErrnoException | null)?.code ?? 'unknown',
      });
      return undefined;
    }
    if (foreground === undefined || foreground === '') return undefined;
    return basename(foreground).replace(/^-/, '') !== shellName;
  }

  function reportShutdownState(): void {
    const live = [...sessions].filter(([, pty]) => pty.pid > 0);
    if (live.length === 0) return;
    const cwds = readCwds(live.map(([, pty]) => pty.pid));
    for (const [ptyId, pty] of live) {
      const cwd = cwds.get(pty.pid);
      const programRunning = foregroundProgramRunning(pty);
      if (cwd === undefined && programRunning === undefined) continue;
      post({
        type: 'shutdown-state',
        ptyId,
        ...(cwd === undefined ? {} : { cwd }),
        ...(programRunning === undefined ? {} : { programRunning }),
      });
    }
  }

  function handleShutdown(): void {
    if (shuttingDown) return;
    shuttingDown = true;
    clearAllKillEscalates();
    if (sessions.size === 0) {
      finishShutdown();
      return;
    }
    shutdownToken = setHostTimer(() => {
      shutdownToken = null;
      deps.logger?.warn({ event: 'pty-host-shutdown-deadline', remaining: sessions.size });
      finishShutdown();
    }, shutdownMs);
    reportShutdownState();
    for (const pty of sessions.values()) {
      snapshot(pty, 'before-shutdown');
      startupTraces?.get(pty)?.dispose();
      safeKill(pty);
    }
  }

  deps.parentPort?.on('message', (event) => {
    const message = asIncomingMessage(event.data);
    if (!message) {
      deps.logger?.warn({ event: 'pty-host-unexpected-message' });
      return;
    }
    switch (message.type) {
      case 'create':
        phaseTrace?.mark('message-received', 'point', { ptyId: message.ptyId });
        handleCreate(message);
        break;
      case 'input':
        handleInput(message);
        break;
      case 'resize':
        handleResize(message);
        break;
      case 'kill':
        handleKill(message);
        break;
      case 'pause':
        handlePause(message);
        break;
      case 'resume':
        handleResume(message);
        break;
      case 'shutdown':
        handleShutdown();
        break;
      default:
        deps.logger?.warn({
          event: 'pty-host-unexpected-message',
          type: (message as unknown as { type: string }).type,
        });
        break;
    }
  });

  if (deps.parentPort) phaseTrace?.mark('listener-ready', 'point');

  return {
    snapshotStartup(): void {
      if (!startupTraces) return;
      for (const pty of sessions.values()) snapshot(pty, 'failure');
    },
    killActive(): void {
      killActiveSessions();
    },
    shutdown(): void {
      handleShutdown();
    },
  };
}

export interface HostReapProcess {
  on(event: 'exit', listener: () => void): void;
  on(event: NodeJS.Signals, listener: () => void): void;
  exit(code?: number): void;
}

const REAP_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

const PARENT_POLL_MS = 1_000;

export interface ParentLivenessWatch {
  parentPid: number;
  currentParentPid: () => number;
  probeParent: (pid: number, signal: 0) => void;
  setInterval: (cb: () => void, ms: number) => { unref?: () => void; clear: () => void };
  pollMs?: number;
  logger?: { warn(data: Record<string, unknown>): void };
}

type ParentLoss =
  | { reason: 'ppid-changed'; parentPid: number; currentParentPid: number }
  | { reason: 'ESRCH' | 'EPERM'; parentPid: number };

export function installParentExitShutdown(
  handle: Pick<PtyHostHandle, 'shutdown'>,
  watch: ParentLivenessWatch,
): void {
  let unexpectedCode: string | null = null;
  const detectLoss = (): ParentLoss | null => {
    const currentParentPid = watch.currentParentPid();
    if (currentParentPid !== watch.parentPid) {
      return { reason: 'ppid-changed', parentPid: watch.parentPid, currentParentPid };
    }
    try {
      watch.probeParent(watch.parentPid, 0);
      unexpectedCode = null;
      return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code ?? '(missing)';
      if (code === 'ESRCH' || code === 'EPERM') return { reason: code, parentPid: watch.parentPid };
      if (code !== unexpectedCode) {
        unexpectedCode = code;
        watch.logger?.warn({
          event: 'pty-host-parent-probe-unexpected-errno',
          code,
          parentPid: watch.parentPid,
        });
      }
      return null;
    }
  };
  const poll = watch.setInterval(() => {
    const loss = detectLoss();
    if (!loss) return;
    poll.clear();
    watch.logger?.warn({ event: 'pty-host-parent-gone', ...loss });
    handle.shutdown();
  }, watch.pollMs ?? PARENT_POLL_MS);
  poll.unref?.();
}

function processParentLivenessWatch(
  parentPid: number,
  logger: ParentLivenessWatch['logger'],
): ParentLivenessWatch {
  return {
    parentPid,
    currentParentPid: () => process.ppid,
    probeParent: (pid, signal) => {
      process.kill(pid, signal);
    },
    setInterval: (cb, ms) => {
      const timer = setInterval(cb, ms);
      return {
        unref: () => timer.unref(),
        clear: () => clearInterval(timer),
      };
    },
    logger,
  };
}

export function installHostReaping(handle: PtyHostHandle, proc: HostReapProcess): void {
  let reaped = false;
  const reap = (): void => {
    if (reaped) return;
    reaped = true;
    handle.killActive();
  };
  proc.on('exit', reap);
  for (const signal of REAP_SIGNALS) {
    proc.on(signal, () => {
      reap();
      proc.exit(0);
    });
  }
}

if ((process as NodeJS.Process & { parentPort?: unknown }).parentPort) {
  const parentPort = (process as NodeJS.Process & { parentPort: PtyHostParentPort }).parentPort;
  const hostParentPid = process.ppid;
  void (async () => {
    let log: {
      warn(data: Record<string, unknown>, message?: string): void;
      info(data: Record<string, unknown>, message?: string): void;
    } = {
      warn: (data, message) => console.warn(message ?? '[pty-host] warning', data),
      info: (data, message) => console.info(message ?? '[pty-host] info', data),
    };
    let flushLogger = () => {};
    utilityPhaseTrace?.mark('logger-import', 'begin');
    try {
      const { flushDesktopLogger, getLogger } = await import('../main/desktop-logger.ts');
      log = getLogger('pty-host');
      flushLogger = flushDesktopLogger;
      utilityPhaseTrace?.mark('logger-import', 'end');
    } catch (err) {
      utilityPhaseTrace?.mark('logger-import', 'error');
      const code = (err as { code?: unknown } | null)?.code;
      console.warn('[pty-host] logger unavailable; using console fallback', {
        code: typeof code === 'string' ? code : 'unknown',
      });
    }
    const parentWatchLogger = {
      warn: (o: Record<string, unknown>) => log.warn(o, 'pty-host warning'),
    };
    let spawn: SpawnPty;
    utilityPhaseTrace?.mark('native-import', 'begin');
    try {
      ({ spawn } = await import('node-pty'));
      utilityPhaseTrace?.mark('native-import', 'end');
    } catch (err) {
      utilityPhaseTrace?.mark('native-import', 'error');
      installPtyImportFailureReply(parentPort, err, log);
      installParentExitShutdown(
        {
          shutdown: () => {
            flushLogger();
            process.exit(0);
          },
        },
        processParentLivenessWatch(hostParentPid, parentWatchLogger),
      );
      return;
    }
    const handle = setupPtyHost({
      phaseTrace: utilityPhaseTrace,
      parentPort,
      spawn,
      exitHost: (code) => process.exit(code),
      flushLogger,
      env: process.env,
      cliBinDir: okPackagedCliBinDir(
        process.platform,
        (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
      ),
      logger: {
        warn: (o) => log.warn(o, 'pty-host warning'),
        info: (o) => log.info(o, 'pty-host shell resolution'),
      },
    });
    installHostReaping(handle, process);
    installParentExitShutdown(handle, processParentLivenessWatch(hostParentPid, parentWatchLogger));
  })();
}
