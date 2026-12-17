import type {
  AdvisoryWarning,
  AgentWriteMdSuccess,
  BrokenLinkReason,
  ComponentPropWarning,
  ContentDivergenceWarning,
  ProblemType,
} from '@inkeep/openknowledge-core';
import {
  BRAIN_FULL_AGENT_MESSAGE,
  documentOpenLimitDetail,
} from '@inkeep/openknowledge-core/cloud-constants';
import type { Warning } from '@inkeep/openknowledge-core/public-api';
import { AgentSessionCapacityError, DocumentClosingError } from './agent-sessions.ts';
import { REFUSAL_OUTCOMES } from './agent-write-outcome.ts';
import type { NormalizedSummary, SummaryResponse } from './agent-write-summary.ts';
import { BrainOperationError } from './brain-operation-error.ts';
import { BRAIN_BUSY_TYPE, BrainBusyError, type BrainBusyReason } from './brain-work-budget.ts';
import {
  CONCURRENT_OVERWRITE_REFUSED_DETAIL_WITH_POSITIONS,
  CONCURRENT_OVERWRITE_REFUSED_TITLE,
  CONCURRENT_OVERWRITE_REFUSED_TYPE,
  CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
  ConcurrentOverwriteRefusedError,
  logConcurrentOverwriteRefusal,
} from './concurrent-overwrite-refused-error.ts';
import {
  DOCUMENT_IN_CONFLICT_TITLE,
  DocumentInConflictError,
  documentInConflictDetail,
  logDocumentInConflictRefusal,
} from './conflict-errors.ts';
import {
  type AgentWriteContentDivergence,
  toContentDivergenceWarning,
} from './content-divergence-gate.ts';
import { isDocumentSettlingLoadError } from './document-admission.ts';
import {
  FrontmatterMalformedError,
  frontmatterRefusalDetail,
  logFrontmatterRefusal,
} from './frontmatter-malformed-error.ts';
import { agentSessionCapacityProblem } from './http/agent-session-capacity.ts';
import type { errorResponse, HttpErrorStatus } from './http/error-response.ts';
import { PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } from './public-api/boundary.ts';
import {
  QuarantinedPageOpenError,
  ResidentLimitError,
  ResidentPageSizeLimitError,
} from './resident-limit.ts';
import type { LinkCandidatesOverCapError } from './storage/document-corpus-read-service.ts';
import {
  AgentWriteRefusedError,
  CommittedWriteBookkeepingError,
  CommittedWriteReplayError,
  type HistoryReadRefusal,
  QUARANTINED_PAGE_DETAIL,
  SEGMENT_REFUSED_ERROR_NAME,
  type SegmentRefusalCause,
} from './storage/providers.ts';
import { getMeter, onTelemetryShutdown } from './telemetry-api.ts';

export interface BrainProblem {
  status: HttpErrorStatus;
  type: ProblemType;
  title: string;
  options?: Pick<
    NonNullable<Parameters<typeof errorResponse>[4]>,
    'detail' | 'extensions' | 'extraHeaders' | 'logLevel'
  >;
}

export const LINKS_NOT_READY_RETRY_AFTER_SECONDS = '60';

export function linkCandidatesProblem(error: LinkCandidatesOverCapError): BrainProblem {
  if (!error.retryable)
    return {
      status: 422,
      type: 'urn:openknowledge:error:rename-too-many-documents',
      title: error.message,
    };
  return {
    status: 503,
    type: 'urn:openknowledge:error:links-not-ready',
    title: error.message,
    options: {
      extensions: { committed: false },
      extraHeaders: { 'Retry-After': LINKS_NOT_READY_RETRY_AFTER_SECONDS },
    },
  };
}

function segmentRefusalTitle(lead: string): string {
  return `${lead} the document's durable segment is not accepting writes. Do not retry until storage recovers. Contact the brain administrator if the refusal persists, then reload the document to check its current state.`;
}

function durableAppendFailure(
  cause: unknown,
  titles: { segmentRefusedLead: string; fallback: string },
  staged = false,
): BrainProblem {
  if (cause instanceof AgentWriteRefusedError) return agentWriteRefusalWire(cause);
  if (cause instanceof DocumentClosingError) return documentClosingProblem();
  if (cause instanceof CommittedWriteBookkeepingError)
    return {
      status: 500,
      type: 'urn:openknowledge:error:durable-storage-error',
      title:
        'The write was saved to durable storage and applied to the live document, but finishing the operation failed. Do not repeat the write. Reload the document to check its current state; contact the brain administrator if the problem persists.',
      options: { extensions: { committed: true } },
    };
  if (cause instanceof CommittedWriteReplayError)
    return {
      status: 500,
      type: 'urn:openknowledge:error:durable-storage-error',
      title:
        'The write was saved to durable storage, but updating the live document failed. Do not repeat the write. Reload the document to check its current state; contact the brain administrator if it remains stale.',
      options: { extensions: { committed: true } },
    };
  return {
    status: 500,
    type: 'urn:openknowledge:error:durable-storage-error',
    title:
      cause instanceof Error && cause.name === SEGMENT_REFUSED_ERROR_NAME
        ? segmentRefusalTitle(titles.segmentRefusedLead)
        : titles.fallback,
    ...(staged ? { options: { extensions: { committed: false } } } : {}),
  };
}

function appliedAppendFailureTitle(refusal: SegmentRefusalCause | undefined): string {
  switch (refusal) {
    case 'fence':
    case 'unusable':
    case 'deterministic':
    case 'capacity':
      return 'Write applied in memory, but this server cannot save it to durable storage, so the content will be lost if the server restarts. Do not repeat the write now. Contact the brain administrator; once storage recovers, reload the document and re-apply only what is missing.';
    case 'transient':
    case undefined:
      return 'Write applied in memory but not yet saved to durable storage. The save may still land, so repeating the write now could duplicate it. Reload the document and repeat the write only if its content is missing. Until the save lands, the content will be lost if the server restarts.';
  }
}

export function agentAppendFailure(
  cause: unknown,
  staged = false,
  refusal?: SegmentRefusalCause,
): BrainProblem {
  return durableAppendFailure(
    cause,
    {
      segmentRefusedLead: 'The write could not be persisted:',
      fallback: staged
        ? 'The write was not applied or saved. Reload the document before retrying. If retries fail, contact the brain administrator.'
        : appliedAppendFailureTitle(refusal),
    },
    staged,
  );
}

export function assetRewriteFailureProblem(cause: unknown, handler: string): BrainProblem {
  if (cause instanceof BrainOperationError) return cause.problem;
  const typed = agentWriteProblem(cause, handler);
  if (typed) return typed;
  if (cause instanceof Error && cause.name === SEGMENT_REFUSED_ERROR_NAME)
    return agentAppendFailure(cause);
  return {
    status: 500,
    type: 'urn:openknowledge:error:internal',
    title: 'Internal server error.',
  };
}

export function undoAppendFailure(cause: unknown): BrainProblem {
  return durableAppendFailure(cause, {
    segmentRefusedLead: 'The undo could not be saved:',
    fallback:
      'The undo could not be saved to durable storage. Do not re-issue it: an undo is not idempotent, so repeating it can revert a further change. Reload the document to check its current state before deciding whether to retry.',
  });
}

let agentPatchFmTouchCounter: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null =
  null;
onTelemetryShutdown(() => {
  agentPatchFmTouchCounter = null;
});

export function recordAgentPatchFmTouch(reason: 'intersect' | 'promoted'): void {
  agentPatchFmTouchCounter ||= getMeter().createCounter(
    'ok.frontmatter.agent_patch_fm_touch_total',
    {
      description: 'Count of agent-patch calls refused for touching the frontmatter region.',
    },
  );
  agentPatchFmTouchCounter.add(1, { result: 'rejected', reason });
}

function retryAfterSentence(seconds: number): string {
  return `Retry after ${seconds} second${seconds === 1 ? '' : 's'}.`;
}

function brainBusyProblem(cause: BrainBusyError): BrainProblem {
  const { reason, retryAfterSeconds } = cause;
  return {
    status: 503,
    type: BRAIN_BUSY_TYPE,
    title: `${cause.message} Nothing was written.`,
    options: {
      detail: `${retryAfterSentence(retryAfterSeconds)} The write was refused before any change was made, so retrying it cannot apply it twice.`,
      extensions: { committed: false, reason, retryAfterSeconds },
      extraHeaders: { 'Retry-After': String(retryAfterSeconds) },
      logLevel: 'warn',
    },
  };
}

function busyWithoutCommitClaim(
  reason: BrainBusyReason,
  title: string,
  retryAfterSeconds: number,
): BrainProblem {
  return {
    status: 503,
    type: BRAIN_BUSY_TYPE,
    title,
    options: {
      detail: retryAfterSentence(retryAfterSeconds),
      extensions: { reason, retryAfterSeconds },
      extraHeaders: { 'Retry-After': String(retryAfterSeconds) },
      logLevel: 'warn',
    },
  };
}

function documentClosingProblem(): BrainProblem {
  return busyWithoutCommitClaim(
    'document-closing',
    'This document is being renamed or deleted.',
    1,
  );
}

export function documentSettlingProblem(): BrainProblem {
  return busyWithoutCommitClaim(
    'document-settling',
    'This document is settling an earlier change.',
    1,
  );
}

export function brainBusyWithoutCommitClaim(cause: BrainBusyError): BrainProblem {
  return busyWithoutCommitClaim(cause.reason, cause.message, cause.retryAfterSeconds);
}

export function isAgentWriteProblem(cause: unknown): boolean {
  return agentWriteProblemOf(cause) !== undefined;
}

export function logAgentWriteRefusal(cause: unknown, handler: string): void {
  if (cause instanceof ConcurrentOverwriteRefusedError)
    logConcurrentOverwriteRefusal(cause, handler);
  else if (cause instanceof DocumentInConflictError) logDocumentInConflictRefusal(cause, handler);
  else if (cause instanceof FrontmatterMalformedError) logFrontmatterRefusal(cause, handler);
}

export function agentWriteProblem(cause: unknown, handler: string): BrainProblem | undefined {
  const problem = agentWriteProblemOf(cause);
  if (problem !== undefined) logAgentWriteRefusal(cause, handler);
  return problem;
}

export function agentWriteProblemOf(cause: unknown): BrainProblem | undefined {
  if (cause instanceof ConcurrentOverwriteRefusedError) {
    return {
      status: 409,
      type: CONCURRENT_OVERWRITE_REFUSED_TYPE,
      title: CONCURRENT_OVERWRITE_REFUSED_TITLE,
      options: {
        detail: CONCURRENT_OVERWRITE_REFUSED_DETAIL_WITH_POSITIONS,
        extensions: {
          file: cause.file,
          retryAfterSeconds: CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
        },
        extraHeaders: { 'Retry-After': String(CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS) },
      },
    };
  }
  if (cause instanceof AgentWriteRefusedError) return agentWriteRefusalWire(cause);
  if (cause instanceof DocumentInConflictError) {
    return {
      status: 409,
      type: 'urn:openknowledge:error:document-in-conflict',
      title: DOCUMENT_IN_CONFLICT_TITLE,
      options: {
        detail: documentInConflictDetail(cause),
        extensions: {
          file: cause.file,
          ...REFUSAL_OUTCOMES['urn:openknowledge:error:document-in-conflict'],
        },
      },
    };
  }
  if (cause instanceof FrontmatterMalformedError) {
    return {
      status: 400,
      type: 'urn:openknowledge:error:frontmatter-malformed',
      title: 'Frontmatter YAML is malformed.',
      options: {
        detail: frontmatterRefusalDetail(cause),
        extensions: {
          file: cause.file,
          parseError: cause.parseError,
          ...REFUSAL_OUTCOMES['urn:openknowledge:error:frontmatter-malformed'],
        },
      },
    };
  }
  if (cause instanceof BrainBusyError) return brainBusyProblem(cause);
  if (cause instanceof QuarantinedPageOpenError)
    return {
      status: 413,
      type: 'urn:openknowledge:error:payload-too-large',
      title: 'Document can no longer be opened.',
      options: {
        detail: QUARANTINED_PAGE_DETAIL,
        extensions: { reason: 'document-open-too-large' },
      },
    };
  if (cause instanceof ResidentPageSizeLimitError)
    return {
      status: 413,
      type: 'urn:openknowledge:error:payload-too-large',
      title: 'Document is too large to open.',
      options: {
        detail: documentOpenLimitDetail(cause.limit),
        extensions: { reason: 'document-open-too-large', limit: cause.limit, bytes: cause.size },
      },
    };
  if (cause instanceof ResidentLimitError)
    return busyWithoutCommitClaim(
      'resident-limit',
      "This brain has reached its limit on open documents, by count or by memory, so another one can't open right now. It clears as other documents go idle.",
      5,
    );
  if (cause instanceof DocumentClosingError) return documentClosingProblem();
  if (isDocumentSettlingLoadError(cause)) return documentSettlingProblem();
  if (cause instanceof AgentSessionCapacityError) return agentSessionCapacityProblem();
  return undefined;
}

export function agentWriteMdResponse(
  base: Pick<AgentWriteMdSuccess, 'appliedAt' | 'hints' | 'summary' | 'brokenLinkSuppression'> & {
    brokenLinks: readonly {
      href: string;
      resolvedTo: string | null;
      reason: BrokenLinkReason;
    }[];
  },
  divergence?: AgentWriteContentDivergence,
  advisories: readonly AdvisoryWarning[] = [],
): AgentWriteMdSuccess {
  const divergent = divergence ? toContentDivergenceWarning(divergence) : undefined;
  const warnings = [...(divergent === undefined ? [] : [divergent]), ...advisories];
  return {
    ...base,
    brokenLinks: [...base.brokenLinks],
    ...(divergent === undefined ? {} : { warning: divergent }),
    detail: null,
    warnings,
  };
}

function byteCount(bytes: number): string {
  return bytes === 1 ? '1 byte' : `${bytes} bytes`;
}

const RECONCILED_DETAIL =
  'An edit made on disk at the same time was merged into this write. Your write landed; read the document again before the next edit.';

function divergenceDetail(advisory: ContentDivergenceWarning): string {
  const sizes =
    advisory.actualBytes === advisory.intendedBytes
      ? `the document's text differs from what the write sent, though both are ${byteCount(advisory.actualBytes)}`
      : `the document holds ${byteCount(advisory.actualBytes)}, not the ${byteCount(advisory.intendedBytes)} the write sent`;
  const merged =
    advisory.divergenceType === 'merged-content-mismatch'
      ? ' Edits made since the write read the document were merged into it.'
      : '';
  return `The write landed and is saved, but ${sizes}.${merged} Read the document again before the next edit.`;
}

function componentPropDetail({ component, problems, props }: ComponentPropWarning): string {
  const found = problems.map(({ line, prop, value }) => {
    const where = line === undefined ? `<${component}>` : `<${component}> on line ${line}`;
    return value === undefined
      ? `${where} has no prop ${prop}.`
      : `${where} sets ${prop} to ${JSON.stringify(value)}, a value that ${component} does not allow.`;
  });
  return [...found, `${component} props:`, ...props].join('\n');
}

function publicEditWarning(advisory: AdvisoryWarning): Warning | undefined {
  switch (advisory.kind) {
    case 'content_divergence':
      return { code: 'content_divergence', detail: divergenceDetail(advisory) };
    case 'mermaid_parse_error':
      return {
        code: 'mermaid_parse_error',
        detail: `Mermaid diagram ${advisory.fenceIndex} in the document, starting "${advisory.fenceFirstLine}", will not render${advisory.line === undefined ? '' : ` (line ${advisory.line} of the diagram)`}: ${advisory.message}`,
      };
    case 'disk_edit_reconciled':
      return { code: 'disk_edit_reconciled', detail: advisory.hint ?? RECONCILED_DETAIL };
    case 'component_prop_invalid':
      return { code: 'component_prop_invalid', detail: componentPropDetail(advisory) };
    case 'lint_violation':
    case 'not_applicable_filter':
    case 'link_check_deferred':
      return undefined;
  }
}

export function publicEditWarnings(advisories: readonly AdvisoryWarning[]): Warning[] {
  return advisories.flatMap((advisory) => publicEditWarning(advisory) ?? []);
}

export function historyRefusalProblem(refusal: HistoryReadRefusal): BrainProblem {
  switch (refusal.reason) {
    case 'unavailable':
      return {
        status: 503,
        type: 'urn:openknowledge:error:history-unavailable',
        title:
          refusal.cause === 'archive-reads-saturated'
            ? 'This brain is busy with other history reads.'
            : 'The stored history this version needs is temporarily unreachable.',
        options: {
          detail:
            refusal.cause === 'archive-reads-saturated'
              ? 'Retry after the Retry-After delay, once the other history reads finish.'
              : 'Retry after the Retry-After delay.',
          logLevel: 'warn',
          extraHeaders: { 'Retry-After': PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS },
        },
      };
    case 'version-unreadable':
      return {
        status: 410,
        type: 'urn:openknowledge:error:version-unreadable',
        title: 'This version can no longer be read.',
        options: { detail: VERSION_UNREADABLE_DETAIL[refusal.cause], logLevel: 'warn' },
      };
  }
}

const DAMAGED_HISTORY_DETAIL =
  'Its stored history is incomplete or damaged, so retrying does not help.';

const VERSION_UNREADABLE_DETAIL = {
  gap: DAMAGED_HISTORY_DETAIL,
  digest: DAMAGED_HISTORY_DETAIL,
  quarantined: QUARANTINED_PAGE_DETAIL,
} as const satisfies Record<
  Extract<HistoryReadRefusal, { readonly reason: 'version-unreadable' }>['cause'],
  string
>;

function agentWriteRefusalWire(refusal: AgentWriteRefusedError): BrainProblem {
  switch (refusal.reason) {
    case 'document-too-large':
      return {
        status: 413,
        type: 'urn:openknowledge:error:payload-too-large',
        title:
          'Document is over the maximum size; the write was refused and the document is unchanged.',
        options: {
          detail: refusal.message,
          ...(refusal.size === undefined
            ? {}
            : {
                extensions: { bytes: refusal.size.bytes, maxBytes: refusal.size.limit },
              }),
        },
      };
    case 'document-not-registered':
      return {
        status: 404,
        type: 'urn:openknowledge:error:document-not-found',
        title: 'Document is not registered in durable storage; create or open it before writing.',
      };
    case 'document-replaced':
      return {
        status: 503,
        type: 'urn:openknowledge:error:document-not-available',
        title: 'Document is not available. Retry shortly.',
      };
    case 'project-storage-full':
      return {
        status: 507,
        type: 'urn:openknowledge:error:storage-full',
        title: BRAIN_FULL_AGENT_MESSAGE,
      };
    case 'storage-limit-reached':
      return {
        status: 507,
        type: 'urn:openknowledge:error:storage-limit-reached',
        title: refusal.message,
      };
    default:
      throw new Error(
        `unhandled agent-write refusal reason: ${String(refusal.reason satisfies never)}`,
      );
  }
}

export function summaryResponseFields(normalized: NormalizedSummary): {
  response: SummaryResponse | null;
  stored: string | undefined;
} {
  if (normalized.kind !== 'value') return { response: null, stored: undefined };
  if (normalized.truncatedFrom !== undefined) {
    return {
      response: {
        value: normalized.value,
        truncatedFrom: normalized.truncatedFrom,
        hint: `Summary truncated from ${normalized.truncatedFrom} chars to 80 (max 80).`,
      },
      stored: normalized.value,
    };
  }
  return {
    response: { value: normalized.value, truncatedFrom: null, hint: null },
    stored: normalized.value,
  };
}

let _agentWriteGateFiredCounter: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null =
  null;
onTelemetryShutdown(() => {
  _agentWriteGateFiredCounter = null;
});
function agentWriteGateFiredCounter(): ReturnType<ReturnType<typeof getMeter>['createCounter']> {
  _agentWriteGateFiredCounter ||= getMeter().createCounter('ok.agent_write.gate_fired_total', {
    description:
      'Count of agent writes that ran the Site A content-divergence gate (denominator for the divergence rate). Bounded label: handler ∈ {agent-write-md, acp-document-write, agent-patch, rollback}.',
  });
  return _agentWriteGateFiredCounter;
}

let _agentWriteContentDivergenceCounter: ReturnType<
  ReturnType<typeof getMeter>['createCounter']
> | null = null;
onTelemetryShutdown(() => {
  _agentWriteContentDivergenceCounter = null;
});
function agentWriteContentDivergenceCounter(): ReturnType<
  ReturnType<typeof getMeter>['createCounter']
> {
  _agentWriteContentDivergenceCounter ||= getMeter().createCounter(
    'ok.agent_write.content_divergence_total',
    {
      description:
        'Count of agent writes whose converged Y.Text diverged from the composed intent (numerator for the divergence rate). Bounded labels: handler ∈ {agent-write-md, acp-document-write, agent-patch, rollback}, divergence_type.',
    },
  );
  return _agentWriteContentDivergenceCounter;
}

export type DivergenceHandler =
  | 'agent-write-md'
  | 'acp-document-write'
  | 'agent-patch'
  | 'rollback';

export function recordContentDivergenceGate(
  handler: DivergenceHandler,
  divergence: AgentWriteContentDivergence | undefined,
): void {
  agentWriteGateFiredCounter().add(1, { handler });
  if (divergence !== undefined) {
    agentWriteContentDivergenceCounter().add(1, {
      handler,
      divergence_type: divergence.divergenceType,
    });
  }
}
