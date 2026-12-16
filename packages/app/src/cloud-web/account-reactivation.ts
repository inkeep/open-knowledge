import {
  classifyPublicApiError,
  decodeRefusal,
  type PublicApiOutputs,
  publicApiChangeMayHaveApplied,
  publicApiResponseIssueFields,
} from '@inkeep/openknowledge-core/public-api';
import {
  publicApiCall,
  warnUnlabelledPublicApiFailure,
  warnUnreadablePublicApiResponse,
} from '@/lib/public-api-failure';
import { type SignedInAccount, shellAccountApi, showSignedInAccount } from './shell-data';

export type AccountReactivationFailure =
  | { readonly kind: 'signed-in-before-deletion' }
  | { readonly kind: 'offline' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'failed' };

export type AccountReactivation =
  | {
      readonly kind: 'reactivated';
      readonly leftWorkspaces: PublicApiOutputs['me']['deletion']['reactivate']['leftWorkspaces'];
    }
  | { readonly kind: 'already-active' }
  | AccountReactivationFailure;

const REACTIVATE = publicApiCall((api) => api.me.deletion.reactivate);

export async function reactivateSignedInAccount(
  account: SignedInAccount,
): Promise<AccountReactivation> {
  const offlineBeforeCall = !navigator.onLine;
  try {
    const { leftWorkspaces, ...reactivated } = await shellAccountApi(
      account.userId,
    ).me.deletion.reactivate();
    showSignedInAccount(reactivated);
    return { kind: 'reactivated', leftWorkspaces };
  } catch (error) {
    const outcome = reactivationFailure(error, offlineBeforeCall);
    if (outcome.kind === 'already-active') showSignedInAccount({ ...account, deactivatedAt: null });
    return outcome;
  }
}

function reactivationFailure(error: unknown, offlineBeforeCall: boolean): AccountReactivation {
  const failure = classifyPublicApiError(error);
  if (offlineBeforeCall && failure.source === 'transport' && failure.kind === 'network')
    return { kind: 'offline' };
  if (failure.source === 'api' && failure.code === 'CONFLICT' && failure.defined) {
    const { reason } = decodeRefusal(failure.data);
    if (reason === 'account_active') return { kind: 'already-active' };
    if (reason === 'session_before_deactivation') return { kind: 'signed-in-before-deletion' };
  }
  if (failure.kind === 'malformed-response')
    warnUnreadablePublicApiResponse(
      'account-reactivation',
      REACTIVATE.procedure,
      failure.status ?? null,
      publicApiResponseIssueFields(error),
    );
  warnUnlabelledPublicApiFailure('account-reactivation', REACTIVATE.procedure, failure, error);
  return publicApiChangeMayHaveApplied(failure) ? { kind: 'unconfirmed' } : { kind: 'failed' };
}
