import type { ProblemType } from '@inkeep/openknowledge-core';
import {
  type BrainRefusalReason,
  OPERATION_REFUSAL_REASONS_BY_SLUG,
  type OperationRefusalReason,
} from '@inkeep/openknowledge-core/public-api';
import { BrainOperationError } from './brain-operation-error.ts';
import { BrainOperationRefusal, type BrainRefusalStatus } from './brain-request-refusal.ts';
import { agentAppendFailure, agentWriteProblem } from './brain-responses.ts';
import { classifyStorageFailureCode, storageFailureCode } from './fs-errno.ts';
import { getLogger } from './runtime-logger.ts';
import {
  CommittedWriteBookkeepingError,
  CommittedWriteReplayError,
  SEGMENT_REFUSED_ERROR_NAME,
} from './storage/providers.ts';

const PROBLEM_TYPE_PREFIX = 'urn:openknowledge:error:';

const log = getLogger('store-operation-refusal');

export function storeRefusal(
  status: BrainRefusalStatus,
  type: ProblemType,
  title: string,
  options: {
    readonly detail?: string;
    readonly lasting?: boolean;
    readonly cause?: unknown;
  } = {},
): BrainOperationRefusal {
  const { detail, lasting, cause } = options;
  return new BrainOperationRefusal(status, type, title, {
    ...(detail === undefined ? {} : { details: { detail } }),
    ...(lasting === undefined ? {} : { lasting }),
    ...(cause === undefined ? {} : { cause }),
  });
}

function storeWriteFailure(title: string, error: unknown): never {
  if (error instanceof BrainOperationRefusal) throw error;
  const code = storageFailureCode(error);
  if (code === undefined) throw error;
  switch (classifyStorageFailureCode(code)) {
    case 'full':
      throw storeRefusal(507, 'urn:openknowledge:error:storage-full', title, {
        detail: code,
        lasting: true,
        cause: error,
      });
    case 'busy':
      throw storeRefusal(503, 'urn:openknowledge:error:storage-error', title, {
        detail: code,
        cause: error,
      });
    case 'error':
      throw storeRefusal(503, 'urn:openknowledge:error:storage-error', title, {
        detail: code,
        lasting: true,
        cause: error,
      });
  }
}

type SharedRefusalReason = Extract<BrainRefusalReason, OperationRefusalReason>;

export const COMMITTED_REASON_INVITES_RETRY: Readonly<Record<SharedRefusalReason, boolean>> = {
  invalid_request: false,
  reserved_name: false,
  invalid_frontmatter: false,
  already_exists: false,
  in_conflict: false,
  conflict: true,
  url_not_allowed: false,
  storage_error: false,
  storage_full: false,
  unavailable: true,
};

function sharedReasonOf(reason: string | undefined): SharedRefusalReason | undefined {
  return reason !== undefined && Object.hasOwn(COMMITTED_REASON_INVITES_RETRY, reason)
    ? (reason as SharedRefusalReason)
    : undefined;
}

interface CommittedFailure {
  readonly status: number;
  readonly type: ProblemType;
  readonly reason: string | undefined;
  readonly detail?: string;
}

function committedFailureOf(error: unknown, title: string): CommittedFailure {
  if (
    error instanceof CommittedWriteReplayError ||
    error instanceof CommittedWriteBookkeepingError
  ) {
    log.error(
      { err: error.cause, extensions: { doc: error.doc, epoch: error.epoch, committed: true } },
      title,
    );
    return {
      status: 503,
      type: 'urn:openknowledge:error:durable-storage-error',
      reason: 'storage_error',
    };
  }
  if (error instanceof BrainOperationRefusal) {
    const { status, type } = error.failureClass();
    return {
      status,
      type,
      reason: error.data.reason,
      ...(error.data.detail === undefined ? {} : { detail: error.data.detail }),
    };
  }
  const problem =
    error instanceof BrainOperationError ? error.problem : agentWriteProblem(error, 'public-api');
  if (problem !== undefined)
    return {
      status: problem.status,
      type: problem.type,
      reason: OPERATION_REFUSAL_REASONS_BY_SLUG[problem.type.slice(PROBLEM_TYPE_PREFIX.length)],
    };
  const code = storageFailureCode(error);
  if (code !== undefined && classifyStorageFailureCode(code) === 'full')
    return {
      status: 507,
      type: 'urn:openknowledge:error:storage-full',
      reason: 'storage_full',
      detail: code,
    };
  if (code === undefined)
    log.error(
      { err: error },
      'a step after a committed store write failed with an unclassified error; answering it as a storage error',
    );
  return {
    status: 503,
    type: 'urn:openknowledge:error:storage-error',
    reason: 'storage_error',
    detail: code ?? (error instanceof Error ? error.name : 'unknown'),
  };
}

function committedStatus(
  failure: CommittedFailure,
  kept: SharedRefusalReason | undefined,
  invitesRetry: boolean,
): BrainRefusalStatus {
  if (failure.status === 507) return 507;
  if (invitesRetry || failure.status >= 500 || failure.status === 404) return 503;
  return kept !== undefined && failure.status === 409 ? 409 : 400;
}

function answerReason(
  status: BrainRefusalStatus,
  kept: SharedRefusalReason | undefined,
): SharedRefusalReason {
  if (status === 507) return 'storage_full';
  if (status === 503) return 'storage_error';
  return kept ?? 'invalid_request';
}

function storeFailureAfterCommit(title: string, error: unknown): never {
  const failure = committedFailureOf(error, title);
  const shared = sharedReasonOf(failure.reason);
  const invitesRetry = shared !== undefined && COMMITTED_REASON_INVITES_RETRY[shared];
  const kept = invitesRetry ? undefined : shared;
  const status = committedStatus(failure, kept, invitesRetry);
  const detail =
    kept !== undefined && failure.detail !== undefined
      ? failure.detail
      : failure.type.slice(PROBLEM_TYPE_PREFIX.length);
  throw new BrainOperationRefusal(status, failure.type, title, {
    details: { detail, committed: true },
    reason: answerReason(status, kept),
    lasting: true,
    cause: error,
  });
}

export async function afterCommit<T>(title: string, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    return storeFailureAfterCommit(title, error);
  }
}

export async function storeContentWrite<T>(title: string, write: () => Promise<T> | T): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (
      error instanceof CommittedWriteReplayError ||
      error instanceof CommittedWriteBookkeepingError
    )
      return storeFailureAfterCommit(agentAppendFailure(error).title, error);
    if (error instanceof Error && error.name === SEGMENT_REFUSED_ERROR_NAME)
      throw new BrainOperationRefusal(
        503,
        'urn:openknowledge:error:storage-error',
        agentAppendFailure(error).title,
        { details: { detail: error.name, committed: false }, lasting: true, cause: error },
      );
    return storeWriteFailure(title, error);
  }
}
