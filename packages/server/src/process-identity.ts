import { hostname } from 'node:os';
import {
  assessProcessIdentity,
  type ClassifyLockHolderOptions,
  createRecentProcessStartReader as createRecentReader,
  type LockHolderAssessment,
  type LockHolderIdentity,
  type LockHolderVerdict,
  type LockOwnerFields,
  type ProcessStart,
  type ProcessStartReader,
  type ReadProcessStartOptions,
  type RecentProcessStartReaderOptions,
  readSystemProcessStart,
} from '@inkeep/openknowledge-core/server';
import { getLogger } from './logger.ts';
import { getMachineId } from './machine-id.ts';
import { isProcessAlive } from './process-alive.ts';

export {
  type ClassifyLockHolderOptions,
  type LockHolderAssessment,
  type LockHolderIdentity,
  type LockHolderVerdict,
  type LockOwnerFields,
  type ProcessStart,
  type ProcessStartCause,
  type ProcessStartReader,
  type ProcessStartToken,
  parseProcessStartToken,
  processStartToken,
  type ReadProcessStartOptions,
  type RecentProcessStartReaderOptions,
  readBootStartedAtMs,
  readPsProcessStart,
  recordsLockOwner,
  registerNativeProcessStartReader,
  TOKEN_TOLERANCE_MS,
  type UnverifiedLockHolderCause,
  verdictHoldsLock,
} from '@inkeep/openknowledge-core/server';

function warnMissingReader(): void {
  getLogger('process-identity').warn(
    { event: 'process-start-reader-missing' },
    '[process-identity] no Windows process-start reader is registered, so lock holders cannot be verified; later reads are not recorded again while it stays missing',
  );
}

export function readProcessStart(
  pid: number,
  options: ReadProcessStartOptions = {},
): ProcessStart | null {
  return readSystemProcessStart(pid, options, warnMissingReader);
}

export function createRecentProcessStartReader(
  options: RecentProcessStartReaderOptions,
): ProcessStartReader {
  return createRecentReader({ ...options, read: options.read ?? readProcessStart });
}

export function isLockFromThisMachine(
  lock: LockOwnerFields,
  local: { readonly machineId?: string; readonly host?: string } = {},
): boolean {
  if (typeof lock.machineId === 'string') {
    return lock.machineId === (local.machineId ?? getMachineId());
  }
  return typeof lock.hostname === 'string' && lock.hostname === (local.host ?? hostname());
}

export function assessLockHolder(
  lock: LockHolderIdentity,
  options: ClassifyLockHolderOptions = {},
): LockHolderAssessment {
  return assessProcessIdentity(
    lock,
    {
      ...options,
      isAlive: options.isAlive ?? isProcessAlive,
      readProcessStart: options.readProcessStart ?? readProcessStart,
    },
    isLockFromThisMachine,
  );
}

export function classifyLockHolder(
  lock: LockHolderIdentity,
  options: ClassifyLockHolderOptions = {},
): LockHolderVerdict {
  return assessLockHolder(lock, options).verdict;
}
