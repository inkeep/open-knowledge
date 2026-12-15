import {
  AmbiguousIgnoreDirectoryError,
  IGNORE_POLICY_UNAVAILABLE_ERRNOS,
  IgnorePolicyUnavailableError,
  NonRegularIgnoreFileError,
} from '@inkeep/openknowledge-server';
import { AdmissionReplicaRetentionError, retentionFailureCause } from './admission-retention.ts';
import { isErrno } from './errno.ts';
import type { DaemonLogger } from './logger.ts';

export function policyFailureCause(error: unknown) {
  return (
    IGNORE_POLICY_UNAVAILABLE_ERRNOS.find((code) =>
      isErrno(error instanceof IgnorePolicyUnavailableError ? error.cause : error, code),
    ) ??
    (error instanceof NonRegularIgnoreFileError
      ? 'nonregular-policy'
      : error instanceof AmbiguousIgnoreDirectoryError
        ? 'ambiguous-policy-directory'
        : 'unknown')
  );
}

export type FolderCleanupStep =
  | 'change-feed'
  | 'liveness'
  | 'auth'
  | 'watcher'
  | 'scan'
  | 'assets'
  | 'queue'
  | 'release-rescan'
  | 'folder-sync-session'
  | 'gate'
  | 'bindings'
  | 'custody'
  | 'daemon';

type FolderFailureKind =
  | 'policy'
  | 'entry'
  | 'directory'
  | 'retention'
  | 'retention-status'
  | 'registration'
  | `cleanup-${FolderCleanupStep}`;

export type FolderFailureReporter = (kind: FolderFailureKind, error: unknown) => void;

export function createFolderFailureReporter(logger: DaemonLogger): FolderFailureReporter {
  const nextDiagnosticAt = new Map<string, number>();
  return (kind, error) => {
    const policyCause = policyFailureCause(
      error instanceof AdmissionReplicaRetentionError ? error.cause : error,
    );
    const cause =
      policyCause !== 'unknown'
        ? policyCause
        : kind === 'retention' ||
            kind === 'cleanup-custody' ||
            error instanceof AdmissionReplicaRetentionError
          ? retentionFailureCause(error)
          : 'unknown';
    const key = `${kind}:${cause}`;
    const now = performance.now();
    if (now < (nextDiagnosticAt.get(key) ?? -Infinity)) return;
    nextDiagnosticAt.set(key, now + 60_000);
    logger.warn(
      { event: `folder.${kind}-unavailable`, cause },
      'folder sync could not complete a filesystem or recovery operation',
    );
  };
}
