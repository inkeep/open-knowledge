import type { ProblemType } from '@inkeep/openknowledge-core';
import type {
  BrainRefusalReason,
  BrainRequestRefusalAnswer,
} from '@inkeep/openknowledge-core/public-api';

const REFUSAL_CODES = {
  400: 'BAD_REQUEST',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  503: 'SERVICE_UNAVAILABLE',
  507: 'INSUFFICIENT_STORAGE',
} as const;

export type BrainRefusalStatus = keyof typeof REFUSAL_CODES;
export type BrainRefusalCode = (typeof REFUSAL_CODES)[BrainRefusalStatus];
export type BrainRefusalDetails = Omit<BrainRequestRefusalAnswer, 'reason'>;

const REASON_BY_TYPE: Partial<Record<ProblemType, BrainRefusalReason>> = {
  'urn:openknowledge:error:invalid-request': 'invalid_request',
  'urn:openknowledge:error:path-escape': 'invalid_request',
  'urn:openknowledge:error:symlink-refused': 'invalid_request',
  'urn:openknowledge:error:reserved-doc-name': 'reserved_name',
  'urn:openknowledge:error:frontmatter-malformed': 'invalid_frontmatter',
  'urn:openknowledge:error:doc-not-found': 'not_found',
  'urn:openknowledge:error:doc-already-exists': 'already_exists',
  'urn:openknowledge:error:doc-in-conflict': 'in_conflict',
  'urn:openknowledge:error:disk-divergence': 'conflict',
  'urn:openknowledge:error:stale-external-write': 'stale_write',
  'urn:openknowledge:error:doc-removed': 'document_removed',
  'urn:openknowledge:error:branch-switched': 'conflict',
  'urn:openknowledge:error:config-not-writable': 'config_not_writable',
  'urn:openknowledge:error:forbidden': 'out_of_scope',
  'urn:openknowledge:error:url-not-allowed': 'url_not_allowed',
  'urn:openknowledge:error:shadow-not-configured': 'history_unavailable',
  'urn:openknowledge:error:store-refused': 'not_saved',
  'urn:openknowledge:error:storage-error': 'storage_error',
  'urn:openknowledge:error:storage-readonly': 'storage_error',
  'urn:openknowledge:error:collision-exhaustion': 'storage_error',
  'urn:openknowledge:error:storage-full': 'storage_full',
};

const REASON_BY_STATUS: Record<BrainRefusalStatus, BrainRefusalReason> = {
  400: 'invalid_request',
  403: 'out_of_scope',
  404: 'not_found',
  409: 'conflict',
  503: 'unavailable',
  507: 'storage_full',
};

export class BrainOperationRefusal extends Error {
  override readonly name = 'ProjectOperationRefusal';
  readonly code: BrainRefusalCode;
  readonly data: BrainRequestRefusalAnswer;
  readonly lasting: boolean;
  readonly #status: BrainRefusalStatus;
  readonly #type: ProblemType;

  constructor(
    status: BrainRefusalStatus,
    type: ProblemType,
    title: string,
    options: {
      readonly details?: BrainRefusalDetails;
      readonly cause?: unknown;
      readonly lasting?: boolean;
      readonly reason?: BrainRefusalReason;
    } = {},
  ) {
    super(title, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = REFUSAL_CODES[status];
    this.data = {
      reason: options.reason ?? refusalReasonFor(type, status),
      ...options.details,
    };
    this.lasting = options.lasting ?? false;
    this.#status = status;
    this.#type = type;
  }

  failureClass(): { readonly status: BrainRefusalStatus; readonly type: ProblemType } {
    return { status: this.#status, type: this.#type };
  }
}

export function isRefusalStatus(status: number): status is BrainRefusalStatus {
  return Object.hasOwn(REFUSAL_CODES, status);
}

export function refusalReasonFor(type: ProblemType, status: number): BrainRefusalReason {
  return (
    REASON_BY_TYPE[type] ?? (isRefusalStatus(status) ? REASON_BY_STATUS[status] : 'storage_error')
  );
}
