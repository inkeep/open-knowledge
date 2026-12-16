import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { currentCliCommandName } from '@inkeep/openknowledge-core';
import {
  assessLockHolder,
  isLockFromThisMachine,
  isValidLockPid,
  type LockName,
  type LockOwnerFields,
  lockFilePath,
  machineIdFilePath,
  type ProcessLockMetadata,
  type ProcessStartCause,
  type ProcessStartReader,
  recordsLockOwner,
  toProcessLockMetadata,
} from '@inkeep/openknowledge-server/cli-support';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import { explainUnconfirmedHolder } from './holder-process-start.ts';

export type LockState =
  | { status: 'missing'; lockPath: string }
  | { status: 'corrupt'; lockPath: string; text: string; foreignHost?: boolean }
  | { status: 'read-error'; lockPath: string; error: string }
  | {
      status: 'foreign-host';
      lockPath: string;
      lock: ProcessLockMetadata;
    }
  | { status: 'unverified-owner'; lockPath: string; pid: number }
  | { status: 'dead-pid'; lockPath: string; lock: ProcessLockMetadata; text: string }
  | { status: 'reused-pid'; lockPath: string; lock: ProcessLockMetadata; text: string }
  | {
      status: 'alive';
      lockPath: string;
      lock: ProcessLockMetadata;
      identityCause?: ProcessStartCause;
    };

interface InspectLockOptions {
  isAlive?: (pid: number) => boolean;
  readProcessStart?: ProcessStartReader;
  readBootInstant?: () => number | null;
  host?: string;
  machineId?: string;
}

export function inspectLock(
  lockDir: string,
  lockName: LockName,
  opts: InspectLockOptions = {},
): LockState {
  const lockPath = lockFilePath(lockDir, lockName);
  let raw: string;
  try {
    raw = readFileSync(lockPath, 'utf-8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { status: 'missing', lockPath };
    }
    return {
      status: 'read-error',
      lockPath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'corrupt', lockPath, text: raw };
  }
  const metadata: LockOwnerFields = parsed && typeof parsed === 'object' ? parsed : {};
  const hasOwner = recordsLockOwner(metadata);
  const foreignHost = hasOwner && !isLockFromThisMachine(metadata, opts);
  if (!parsed || typeof parsed !== 'object' || !isValidLockPid((parsed as { pid?: unknown }).pid)) {
    return {
      status: 'corrupt',
      lockPath,
      text: raw,
      ...(foreignHost ? { foreignHost: true } : {}),
    };
  }
  const lock = toProcessLockMetadata(parsed as { pid: number });
  const { pid } = lock;
  if (foreignHost) {
    return { status: 'foreign-host', lockPath, lock };
  }
  const assessment = assessLockHolder(lock, {
    isAlive: opts.isAlive,
    readProcessStart: opts.readProcessStart,
    readBootInstant: opts.readBootInstant,
    sameMachine: hasOwner,
  });
  switch (assessment.verdict) {
    case 'gone':
      return { status: 'dead-pid', lockPath, lock, text: raw };
    case 'replaced':
      return { status: 'reused-pid', lockPath, lock, text: raw };
    case 'unverified':
      switch (assessment.cause) {
        case 'unverified-owner':
          return { status: 'unverified-owner', lockPath, pid };
        case 'foreign-host':
          return { status: 'foreign-host', lockPath, lock };
        default:
          return { status: 'alive', lockPath, lock, identityCause: assessment.cause };
      }
    case 'writer':
      return { status: 'alive', lockPath, lock };
    default: {
      const exhaustive: never = assessment;
      return exhaustive;
    }
  }
}

export interface UnconfirmedLockHolder {
  readonly cause: ProcessStartCause;
  readonly pid: number;
  readonly lockPath: string;
}

export function unconfirmedLockHolder(state: LockState): UnconfirmedLockHolder | undefined {
  return state.status === 'alive' && state.identityCause !== undefined
    ? { cause: state.identityCause, pid: state.lock.pid, lockPath: state.lockPath }
    : undefined;
}

export function describeUnconfirmedHolder(
  holder: UnconfirmedLockHolder,
  platform: NodeJS.Platform = process.platform,
): string {
  const { reason, recovery, confirmFirst, laterConfirmation } = explainUnconfirmedHolder(
    { ...holder, platform, nativeFailures: [] },
    false,
  );
  const described = `${reason}, and \`${currentCliCommandName()} stop\` will not signal it. ${recovery}${confirmFirst}`;
  return laterConfirmation === undefined ? described : `${described} ${laterConfirmation}`;
}

export function describeUnconfirmedHolderLockRemoval(lockPath: string): string {
  return `Once you have confirmed no OpenKnowledge server is running for this brain, remove ${lockPath}.`;
}

export function describeUnrecordedOwner(pid: number): string {
  return `does not record its owning machine, and its recorded process ${pid} is still running on this machine`;
}

export function describeForeignOwner(lock: ProcessLockMetadata): string {
  return typeof lock.machineId === 'string'
    ? `records a machine ID different from the one in ${machineIdFilePath()}`
    : `records only the host ${escapeDisplayPath(lock.hostname)}, not this machine's ${hostname()}`;
}

function homeFolderVariable(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'USERPROFILE' : 'HOME';
}

function describeMissingProcessStart(lock: ProcessLockMetadata): string {
  return lock.processStart === undefined
    ? ` This lock records no process start; a server started by this release records one, which lets \`${currentCliCommandName()} stop\` confirm it from any home folder.`
    : '';
}

function stopRoutes(): string {
  const command = currentCliCommandName();
  return `\`${command} stop <brain>\` for a brain the app runs, Ctrl+C where \`${command} start\` runs, or, for a server an AI tool started, ending its process (left alone, it stops 30 minutes after its last client disconnects)`;
}

export function describeOtherHomeFolderRemedy(
  lock: ProcessLockMetadata,
  platform: NodeJS.Platform,
): string {
  return (
    `If the server was started on this machine from another account, stop it as that account: ${stopRoutes()}. ` +
    `If it was started from this account with a different home folder, do the same with \`${homeFolderVariable(platform)}\` set to that folder. ` +
    `Otherwise stop it from the machine that owns the lock.${describeMissingProcessStart(lock)}`
  );
}

function describeOtherHomeFolderCleanupRemedy(
  lock: ProcessLockMetadata,
  platform: NodeJS.Platform,
): string {
  return (
    `If the server was started on this machine from another account, stop it as that account while it is running (${stopRoutes()}); once it has exited, the next server started from that account replaces the lock. ` +
    `If it was started from this account with a different home folder, do the same with \`${homeFolderVariable(platform)}\` set to that folder. ` +
    `Otherwise do the same on the machine that owns the lock.${describeMissingProcessStart(lock)}`
  );
}

export type LockOwnershipOperation = 'cleanup' | 'start';

function keepTheLockUntilConfirmed(
  lockPath: string,
  operation: LockOwnershipOperation = 'cleanup',
): string {
  return (
    'Confirm that no OpenKnowledge server is using this directory on the owning machine or any other machine sharing it. ' +
    `Only then remove the stale lock file at ${lockPath} and ${operation === 'start' ? 'start again' : 'retry cleanup'}.`
  );
}

export function describeForeignHostRemedy(
  state: Extract<LockState, { status: 'foreign-host' }>,
  platform: NodeJS.Platform = process.platform,
  operation: LockOwnershipOperation = 'cleanup',
): string {
  const { lock, lockPath } = state;
  const remedy =
    typeof lock.machineId === 'string'
      ? describeOtherHomeFolderCleanupRemedy(lock, platform)
      : `If ${escapeDisplayPath(lock.hostname)} is another machine, stop OpenKnowledge there; if it is an earlier name of this machine, stop OpenKnowledge here if it is still running.`;
  return `${remedy} ${keepTheLockUntilConfirmed(lockPath, operation)}`;
}

export function describeLockOwnershipRefusal(
  state: Extract<LockState, { status: 'foreign-host' | 'corrupt' | 'unverified-owner' }>,
  platform: NodeJS.Platform = process.platform,
  operation: LockOwnershipOperation = 'cleanup',
): string {
  const { lockPath } = state;
  const refused = operation === 'start' ? 'Cannot start' : 'Cannot verify shutdown';
  if (state.status === 'unverified-owner') {
    return (
      `${refused}: the server lock at ${lockPath} ${describeUnrecordedOwner(state.pid)}. ` +
      `Check whether process ${state.pid} is an OpenKnowledge server. If it is, stop it and ${operation === 'start' ? 'start again' : 'retry'}. ` +
      'Do not remove the lock file while that process is running.'
    );
  }
  if (state.status === 'corrupt') {
    return (
      `${refused}: the server lock at ${lockPath} records a machine ID or host name that is not this machine's, so its server may run on another machine, or on this one from another account, with a different home folder, or under an earlier host name. ` +
      `Stop OpenKnowledge wherever it was started. ${keepTheLockUntilConfirmed(lockPath, operation)}`
    );
  }
  return `${refused}: the server lock at ${lockPath} ${describeForeignOwner(state.lock)}. ${describeForeignHostRemedy(state, platform, operation)}`;
}
