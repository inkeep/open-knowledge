import {
  currentCliCommandName,
  openKnowledgeUserHomeDisplayPath,
} from '@inkeep/openknowledge-core';
import {
  type ProcessStart,
  type ProcessStartCause,
  readProcessStart,
} from '@inkeep/openknowledge-server/cli-support';
import { confirmBeforeEnding } from './end-process-advice.ts';
import {
  type NativeFailure,
  readWindowsNativeProcessStart,
} from './windows-process-start-reader.ts';

export interface HolderProcessStartOptions {
  platform?: NodeJS.Platform;
  onNativeFailure?: (failure: NativeFailure) => void;
}

export function readHolderProcessStart(
  pid: number,
  options: HolderProcessStartOptions = {},
): ProcessStart | null {
  return readProcessStart(pid, {
    platform: options.platform,
    readNative: (nativePid) =>
      readWindowsNativeProcessStart(nativePid, { onNativeFailure: options.onNativeFailure }),
  });
}

export function describeHolderStartReadFailure(args: {
  platform: NodeJS.Platform;
  pid: number;
  nativeFailures: readonly NativeFailure[];
  causeRecorded: boolean;
}): string {
  const { platform, pid, nativeFailures, causeRecorded } = args;
  const componentUnavailable = nativeFailures.some((failure) => {
    switch (failure.kind) {
      case 'unavailable':
        return true;
      case 'query-failed':
        return false;
      default: {
        const exhaustive: never = failure.kind;
        return exhaustive;
      }
    }
  });
  const windowsRecovery =
    nativeFailures.length === 0
      ? ''
      : componentUnavailable
        ? 'Reinstall OpenKnowledge to restore the Windows component that verifies process identity. '
        : 'The Windows component loaded but the operating system refused the query, so reinstalling will not help; retry from an account that can inspect that process. ';
  const probeRecovery =
    platform === 'linux'
      ? `Linux reads the process start from /proc/${pid}/stat and /proc/stat; restore read access to /proc and retry. `
      : platform === 'darwin'
        ? 'macOS reads the process start with ps, and that read failed, as it does inside some sandboxes; retry from a shell where ps can run. '
        : platform === 'win32'
          ? windowsRecovery
          : '';
  const causeRecord =
    nativeFailures.length > 0 && causeRecorded
      ? `The failure detail is recorded in the CLI log under ${openKnowledgeUserHomeDisplayPath('logs')}. `
      : '';
  return probeRecovery + causeRecord;
}

export interface UnconfirmedHolderStart {
  readonly cause: ProcessStartCause;
  readonly pid: number;
  readonly lockPath: string;
  readonly platform: NodeJS.Platform;
  readonly nativeFailures: readonly NativeFailure[];
}

export interface UnconfirmedHolderExplanation {
  readonly reason: string;
  readonly recovery: string;
  readonly confirmFirst: string;
  readonly laterConfirmation?: string;
}

function unconfirmedHolderReason(holder: UnconfirmedHolderStart): string {
  const { pid, lockPath } = holder;
  switch (holder.cause) {
    case 'process-start-unreadable':
      return `Could not read when process ${pid} started, so it cannot be confirmed as the server that wrote ${lockPath}`;
    case 'process-start-incomparable':
      return `The start of process ${pid} cannot be compared with the start recorded in ${lockPath}, so it cannot be confirmed as the server that wrote the lock`;
    case 'process-start-mismatch':
      return `Process ${pid} started before the start recorded in ${lockPath}, so it cannot be confirmed as the server that wrote the lock`;
    case 'process-started-after-lock':
      return `Process ${pid} started after the server lock at ${lockPath} was written, so it cannot be confirmed as the server that wrote the lock`;
    case 'recorded-start-in-future':
      return `The server lock at ${lockPath} records a start later than the current time on this machine, so process ${pid} cannot be confirmed as the server that wrote it`;
    case 'writer-identity-unrecorded':
      return `The server lock at ${lockPath} records neither a machine ID nor a process start, as locks written by version 0.25.0 and earlier do, so process ${pid} cannot be confirmed as the server that wrote it`;
    default: {
      const exhaustive: never = holder.cause;
      return exhaustive;
    }
  }
}

export function explainUnconfirmedHolder(
  holder: UnconfirmedHolderStart,
  causeRecorded: boolean,
): UnconfirmedHolderExplanation {
  const { pid, platform, nativeFailures } = holder;
  return {
    reason: unconfirmedHolderReason(holder),
    recovery:
      holder.cause === 'process-start-unreadable'
        ? describeHolderStartReadFailure({ platform, pid, nativeFailures, causeRecorded })
        : '',
    confirmFirst: confirmBeforeEnding(pid),
    ...(holder.cause === 'writer-identity-unrecorded'
      ? {
          laterConfirmation: `A server you start again with this release records its machine ID, so \`${currentCliCommandName()} stop\` can confirm it.`,
        }
      : {}),
  };
}
