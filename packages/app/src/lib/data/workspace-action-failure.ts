import {
  classifyPublicApiError,
  isPrincipalMismatchRefusal,
  isWorkspaceRuleRefusal,
  publicApiChangeMayHaveApplied,
  scopeNotFoundResource,
} from '@inkeep/openknowledge-core/public-api';

export type WorkspaceActionFailureBase =
  | { readonly kind: 'superseded' }
  | { readonly kind: 'workspace-unavailable' }
  | { readonly kind: 'invitation-unavailable' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'failed' };

type WorkspaceRefusalKind =
  | 'outside-company-domains'
  | 'limit'
  | 'domain-refused'
  | 'already-invited'
  | 'already-member'
  | 'invitation-answered'
  | 'last-owner'
  | 'last-brain-owner'
  | 'brain-access-blocked'
  | 'sole-brain-owner'
  | 'brain-unshareable'
  | 'gone';

function notFoundFailure(error: unknown): WorkspaceActionFailureBase {
  switch (scopeNotFoundResource(error)) {
    case 'workspace':
      return { kind: 'workspace-unavailable' };
    case 'invitation':
      return { kind: 'invitation-unavailable' };
    default:
      return { kind: 'failed' };
  }
}

export function classifyWorkspaceActionFailure<
  TRefusal extends { readonly kind: WorkspaceRefusalKind },
>(
  error: unknown,
  refusalOf: (code: 'FORBIDDEN' | 'CONFLICT', data: unknown) => TRefusal | undefined,
): WorkspaceActionFailureBase | TRefusal {
  if (isPrincipalMismatchRefusal(error)) return { kind: 'superseded' };
  const classified = classifyPublicApiError(error);
  if (publicApiChangeMayHaveApplied(classified)) return { kind: 'unanswered' };
  if (classified.source !== 'api') return { kind: 'failed' };
  const data = classified.defined ? classified.data : undefined;
  switch (classified.code) {
    case 'UNAUTHORIZED':
      return { kind: 'superseded' };
    case 'NOT_FOUND':
      return notFoundFailure(error);
    case 'FORBIDDEN':
      return refusalOf(classified.code, data) ?? { kind: 'refused' };
    case 'CONFLICT':
      return (
        refusalOf(classified.code, data) ??
        (isWorkspaceRuleRefusal(data) ? { kind: 'refused' } : { kind: 'busy' })
      );
    case 'SERVICE_UNAVAILABLE':
      return { kind: 'busy' };
    default:
      return { kind: 'failed' };
  }
}

export function workspaceActionFailureRefresh(
  kind:
    | WorkspaceActionFailureBase['kind']
    | Exclude<WorkspaceRefusalKind, 'last-owner' | 'last-brain-owner'>,
): 'access' | 'access-and-stale-reads' | 'stale-reads' | null {
  switch (kind) {
    case 'refused':
    case 'workspace-unavailable':
    case 'outside-company-domains':
      return 'access';
    case 'sole-brain-owner':
    case 'brain-unshareable':
    case 'invitation-unavailable':
      return 'access-and-stale-reads';
    case 'already-invited':
    case 'already-member':
    case 'invitation-answered':
    case 'gone':
    case 'busy':
    case 'unanswered':
      return 'stale-reads';
    case 'superseded':
    case 'limit':
    case 'domain-refused':
    case 'brain-access-blocked':
    case 'failed':
      return null;
  }
}
