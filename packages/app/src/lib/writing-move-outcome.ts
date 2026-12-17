import {
  classifyPublicApiError,
  type PublicApiErrorKind,
  publicApiChangeMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import { type DocumentImportRefusal, documentImportRefusal } from './document-import-refusal';
import {
  PendingWritingPartlyMovedError,
  PendingWritingReaderLoadError,
  PendingWritingSourceNotClearedError,
  PendingWritingTargetOccupiedError,
  PendingWritingUnreadableError,
} from './pending-brain-recovery';

export type WritingMoveFailure =
  | 'transient'
  | 'busy'
  | 'name-taken'
  | 'too-large'
  | 'out-of-storage'
  | 'refused'
  | 'unreadable'
  | 'reload-required';

export type WritingMoveOutcome =
  | { readonly kind: 'moved'; readonly pages: readonly string[] }
  | { readonly kind: 'old-copy-kept'; readonly pages: readonly string[] }
  | {
      readonly kind: 'partly-moved';
      readonly pages: readonly string[];
      readonly failure: WritingMoveFailure;
    }
  | { readonly kind: 'not-moved'; readonly failure: WritingMoveFailure };

export function writingLanded(
  outcome: WritingMoveOutcome,
): outcome is Extract<WritingMoveOutcome, { kind: 'moved' | 'old-copy-kept' }> {
  return outcome.kind === 'moved' || outcome.kind === 'old-copy-kept';
}

export function pagesThatArrived(outcome: WritingMoveOutcome): readonly string[] {
  return outcome.kind === 'not-moved' ? [] : outcome.pages;
}

const FAILURE_BY_REFUSAL: Readonly<Record<DocumentImportRefusal['reason'], WritingMoveFailure>> = {
  'case-clash': 'name-taken',
  'name-taken': 'name-taken',
  'not-a-folder': 'refused',
  'reserved-name': 'refused',
  'invalid-name': 'refused',
  'too-large': 'too-large',
  quota: 'out-of-storage',
  'out-of-storage': 'out-of-storage',
  busy: 'busy',
};

const FAILURE_BY_KIND: ReadonlyMap<PublicApiErrorKind, WritingMoveFailure> = new Map([
  ['unavailable', 'transient'],
  ['unauthorized', 'transient'],
  ['rate-limited', 'busy'],
  ['payload-too-large', 'too-large'],
  ['storage-full', 'out-of-storage'],
] satisfies [PublicApiErrorKind, WritingMoveFailure][]);

export function writingMoveFailureOf(error: unknown): WritingMoveFailure {
  if (error instanceof PendingWritingPartlyMovedError) return writingMoveFailureOf(error.cause);
  if (error instanceof PendingWritingReaderLoadError) return 'reload-required';
  if (error instanceof PendingWritingTargetOccupiedError) return 'name-taken';
  if (error instanceof PendingWritingUnreadableError) return 'unreadable';
  const refusal = documentImportRefusal(error);
  if (refusal !== null) return FAILURE_BY_REFUSAL[refusal.reason];
  const failure = classifyPublicApiError(error);
  if (failure.source === 'client' && failure.kind === 'invalid-request') return 'refused';
  if (publicApiChangeMayHaveApplied(failure) || failure.source !== 'api') return 'transient';
  return FAILURE_BY_KIND.get(failure.kind) ?? 'refused';
}

function arrivedBefore(error: unknown): readonly string[] {
  if (error instanceof PendingWritingPartlyMovedError) return error.arrived;
  if (error instanceof PendingWritingUnreadableError) return error.arrived;
  return [];
}

export async function runWritingMove(
  move: () => Promise<readonly string[]>,
): Promise<WritingMoveOutcome> {
  try {
    return { kind: 'moved', pages: await move() };
  } catch (error) {
    console.warn('[create-brain] the writing could not be moved', error);
    if (error instanceof PendingWritingSourceNotClearedError)
      return { kind: 'old-copy-kept', pages: error.documentPaths };
    const failure = writingMoveFailureOf(error);
    const pages = arrivedBefore(error);
    return pages.length > 0
      ? { kind: 'partly-moved', pages, failure }
      : { kind: 'not-moved', failure };
  }
}
