import { BRAIN_FULL_AGENT_MESSAGE } from '@inkeep/openknowledge-core/cloud-constants';
import {
  classifyPublicApiError,
  type ErrorName,
  type OperationRefusalReason,
  type PublicApiErrorClassification,
  type PublicApiErrorKind,
  type PublicApiMeta,
  publicApiCallMayHaveApplied,
  publicApiChangeMayHaveApplied,
  publicApiErrorReference,
} from '@inkeep/openknowledge-core/public-api';
import { storageQuotaFigures, UploadErrorDataSchema } from '@inkeep/openknowledge-core/uploads';
import {
  relayedApiErrorCode,
  relayedApiRetryable,
  wasNotSent,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { asSentence } from '../../utils/as-sentence.ts';
import {
  brainCliDownloadUrl,
  brainCliProduct,
  brainCliProductName,
  OSS_REBUILD_ADVICE,
} from '../running-product.ts';
import { appSignInAdvice, cliLoginAdvice } from '../sign-in-advice.ts';
import { EXIT, exitForRefusal, PUBLIC_API_EXIT_CODES } from './exit-codes.ts';

const CLOUD = 'OpenKnowledge Cloud';

interface Guidance {
  readonly what: string;
  readonly next: string;
}

export interface CommandFacts {
  readonly effect: PublicApiMeta['effect'] | undefined;
}

export const cloudAuthGuidance = () =>
  ({
    unauthorized: {
      what: `${CLOUD} did not accept the sign-in this computer used.`,
      next: `${appSignInAdvice()} ${cliLoginAdvice()}`,
    },
    forbidden: {
      what: `You don't have permission to do this in ${CLOUD}.`,
      next: 'Ask someone who manages the workspace or brain for access.',
    },
  }) satisfies Record<'unauthorized' | 'forbidden', Guidance>;

export const clientOutdatedGuidance = (): Guidance => {
  const product = brainCliProductName();
  return {
    what: `${CLOUD} requires a newer version of OpenKnowledge, so nothing ran.`,
    next:
      product === 'oss'
        ? `${OSS_REBUILD_ADVICE}.`
        : `Run \`${brainCliProduct().cliCommandName} update\`, or download the latest version from ${brainCliDownloadUrl(product)}, then run the command again.`,
  };
};

const kindGuidance = (): Readonly<Partial<Record<PublicApiErrorKind, Guidance>>> => ({
  ...cloudAuthGuidance(),
  'client-outdated': clientOutdatedGuidance(),
  timeout: { what: `${CLOUD} did not respond in time.`, next: 'Try again.' },
  network: {
    what: `Could not reach ${CLOUD}.`,
    next: 'Check your internet connection and try again.',
  },
  aborted: {
    what: `The request to ${CLOUD} was cancelled before it finished.`,
    next: 'Run the command again.',
  },
  unavailable: { what: `${CLOUD} is unavailable right now.`, next: 'Try again in a few minutes.' },
  'rate-limited': {
    what: `${CLOUD} is receiving too many requests.`,
    next: 'Wait a minute and try again.',
  },
  'storage-full': { what: BRAIN_FULL_AGENT_MESSAGE, next: 'Nothing was saved.' },
});

const STORAGE_QUOTA_GUIDANCE: Guidance = {
  what: `This ${CLOUD} brain has run out of storage space, so nothing was saved.`,
  next: 'Contact support@inkeep.com for help before trying again.',
};

function isStorageQuotaRefusal(data: unknown): boolean {
  const refusal = UploadErrorDataSchema.safeParse(data);
  return refusal.success && storageQuotaFigures(refusal.data) !== undefined;
}

const GATEWAY_ANSWER: Guidance = {
  what: `Something other than ${CLOUD} answered. A proxy, firewall or sign-in page may be in the way.`,
  next: 'Check your network and try again.',
};

function appliedWarning(mayHaveApplied: boolean, command: CommandFacts): string | undefined {
  if (!mayHaveApplied || command.effect === 'read') return undefined;
  return 'The change may already have been applied. Check the current state before running the command again.';
}

function guidanceFor(
  classification: PublicApiErrorClassification,
  exit: number,
): Guidance | undefined {
  if (classification.source === 'gateway') return GATEWAY_ANSWER;
  if (exit === EXIT.failed) return undefined;
  if (
    classification.kind === 'storage-full' &&
    classification.defined &&
    isStorageQuotaRefusal(classification.data)
  )
    return STORAGE_QUOTA_GUIDANCE;
  return kindGuidance()[classification.kind];
}

function withWarning(text: string, warning: string | undefined): string {
  return warning === undefined ? text : `${asSentence(text)} ${warning}`;
}

const RETRYABLE_READ_KINDS: ReadonlySet<PublicApiErrorKind> = new Set([
  'timeout',
  'network',
  'aborted',
]);

const NOT_SENT = `Could not reach ${CLOUD}, so nothing was sent. Check your internet connection; running the command again is safe.`;

const TRANSIENT_REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'busy',
] satisfies OperationRefusalReason[]);

function serviceReason(classification: PublicApiErrorClassification): string | undefined {
  if (classification.kind !== 'unavailable' || !classification.defined) return undefined;
  const reason = (classification.data as { reason?: unknown } | undefined)?.reason;
  return typeof reason === 'string' && !TRANSIENT_REASONS.has(reason) ? reason : undefined;
}

export interface OperationFailure {
  readonly code: ErrorName;
  readonly message: string;
  readonly exit: number;
  readonly detail?: Readonly<Record<string, unknown>>;
}

function failureDetail(
  classification: PublicApiErrorClassification,
  exit: number,
  retryable = exit === EXIT.retry,
) {
  return {
    retryable,
    ...(classification.status === undefined ? {} : { status: classification.status }),
    ...(classification.defined && classification.data !== undefined
      ? { data: classification.data }
      : {}),
  };
}

export function operationFailure(error: unknown, command: CommandFacts): OperationFailure {
  const classification = classifyPublicApiError(error);
  const relayedCode = relayedApiErrorCode(error, command.effect === 'read');
  const reference = publicApiErrorReference(error);
  const failed = (text: string, exit: number, retryable?: boolean) => ({
    code: relayedCode,
    message: reference === undefined ? text : `${asSentence(text)} Reference: ${reference}.`,
    exit,
    detail: {
      ...failureDetail(classification, exit, retryable),
      ...(reference === undefined ? {} : { reference }),
    },
  });
  if (classification.kind === 'network' && wasNotSent(error)) {
    return failed(NOT_SENT, EXIT.service, true);
  }
  const mayHaveApplied =
    command.effect === 'read'
      ? publicApiCallMayHaveApplied(classification)
      : publicApiChangeMayHaveApplied(classification);
  const warning = appliedWarning(mayHaveApplied, command);
  const reason = serviceReason(classification);
  const answeredExit =
    (classification.defined ? exitForRefusal(classification.data) : undefined) ??
    ((command.effect === 'read' && RETRYABLE_READ_KINDS.has(classification.kind)) ||
    (classification.kind === 'conflict' && relayedApiRetryable(error, command.effect === 'read'))
      ? EXIT.retry
      : PUBLIC_API_EXIT_CODES[classification.kind]);
  const exit =
    command.effect !== 'read' && mayHaveApplied && answeredExit === EXIT.retry
      ? EXIT.failed
      : answeredExit;
  const guidance = reason === undefined ? guidanceFor(classification, exit) : undefined;
  if (guidance !== undefined)
    return failed(
      warning === undefined
        ? `${guidance.what} ${guidance.next}`
        : withWarning(guidance.what, warning),
      exit,
    );
  const message = error instanceof Error ? error.message : String(error);
  const code = classification.code === undefined ? '' : ` [${relayedCode}]`;
  const data =
    classification.defined && classification.data ? ` ${JSON.stringify(classification.data)}` : '';
  const retry = exit === EXIT.retry ? ` ${kindGuidance().unavailable?.next}` : '';
  return failed(withWarning(`${message}${code}${data}${retry}`, warning), exit);
}
