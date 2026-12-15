import type {
  CloudFolderBranchProblem,
  CloudFolderGitCoverage,
  CloudFolderGitRefusalReason,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { branchChoicesComplete, initialBranchChoices } from './CloudFolderBranchPicker';

export type CoverageReloadReason = Extract<
  CloudFolderGitRefusalReason,
  'stale' | 'coverage-changed'
>;

export type BranchConfirm =
  | { readonly kind: 'idle' }
  | { readonly kind: 'confirming' }
  | {
      readonly kind: 'refused';
      readonly reason: CloudFolderGitRefusalReason;
      readonly problems: readonly CloudFolderBranchProblem[];
    };

export interface CoverageReload {
  readonly why: CoverageReloadReason;
  readonly previous: CloudFolderGitCoverage;
}

export type BranchDialogState =
  | { readonly kind: 'loading'; readonly carry: CoverageReload | null }
  | {
      readonly kind: 'load-failed';
      readonly reason: CloudFolderGitRefusalReason;
      readonly carry: CoverageReload | null;
    }
  | {
      readonly kind: 'ready';
      readonly coverage: CloudFolderGitCoverage;
      readonly status: CloudFolderSafety;
      readonly reloaded: CoverageReload | null;
      readonly confirm: BranchConfirm;
    };

export type BranchDialogEvent =
  | {
      readonly kind: 'coverage-loaded';
      readonly coverage: CloudFolderGitCoverage;
      readonly status: CloudFolderSafety;
    }
  | { readonly kind: 'coverage-failed'; readonly reason: CloudFolderGitRefusalReason }
  | { readonly kind: 'recheck-chosen' }
  | { readonly kind: 'confirm-chosen' }
  | { readonly kind: 'confirm-accepted' }
  | {
      readonly kind: 'confirm-refused';
      readonly reason: CloudFolderGitRefusalReason;
      readonly problems: readonly CloudFolderBranchProblem[];
    };

export const LOADING_BRANCHES: BranchDialogState = { kind: 'loading', carry: null };

function reloadReason(reason: CloudFolderGitRefusalReason): CoverageReloadReason | null {
  return reason === 'stale' || reason === 'coverage-changed' ? reason : null;
}

export function canConfirmBranches(session: BranchDialogState): boolean {
  return (
    session.kind === 'ready' &&
    session.confirm.kind !== 'confirming' &&
    session.coverage.confirmable &&
    branchChoicesComplete(session.coverage, initialBranchChoices(session.coverage))
  );
}

export function transitionBranchDialog(
  session: BranchDialogState,
  event: BranchDialogEvent,
): BranchDialogState {
  switch (event.kind) {
    case 'coverage-loaded': {
      if (session.kind !== 'loading') return session;
      const carry = session.carry;
      return {
        kind: 'ready',
        coverage: event.coverage,
        status: event.status,
        reloaded: carry,
        confirm: { kind: 'idle' },
      };
    }
    case 'coverage-failed':
      return session.kind === 'loading'
        ? { kind: 'load-failed', reason: event.reason, carry: session.carry }
        : session;
    case 'recheck-chosen':
      return session.kind === 'load-failed' ? { kind: 'loading', carry: session.carry } : session;
    case 'confirm-chosen':
      if (session.kind !== 'ready' || !canConfirmBranches(session)) return session;
      return { ...session, confirm: { kind: 'confirming' } };
    case 'confirm-accepted':
      return session.kind === 'ready' && session.confirm.kind === 'confirming'
        ? { ...session, confirm: { kind: 'idle' } }
        : session;
    case 'confirm-refused': {
      if (session.kind !== 'ready' || session.confirm.kind !== 'confirming') return session;
      const why = reloadReason(event.reason);
      if (why !== null)
        return {
          kind: 'loading',
          carry: { previous: session.coverage, why },
        };
      return {
        ...session,
        confirm: { kind: 'refused', reason: event.reason, problems: event.problems },
      };
    }
    default:
      return event satisfies never;
  }
}

export function branchDialogRefusal(
  session: BranchDialogState,
): CloudFolderGitRefusalReason | null {
  if (session.kind === 'load-failed') return session.reason;
  if (session.kind === 'ready' && session.confirm.kind === 'refused') return session.confirm.reason;
  return null;
}

export type BranchDialogLabel = 'loading' | 'load-failed' | 'ready' | 'confirming' | 'refused';

export function branchDialogLabel(session: BranchDialogState): BranchDialogLabel {
  return session.kind === 'ready' && session.confirm.kind !== 'idle'
    ? session.confirm.kind
    : session.kind;
}
