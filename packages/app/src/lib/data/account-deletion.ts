import {
  ACCOUNT_DELETION_ROUTES,
  type AccountDeletionBlocker,
  AccountDeletionCodeSentSchema,
  type AccountDeletionPreview,
  AccountDeletionPreviewSchema,
  type AccountDeletionRefusalCode,
  AccountDeletionRefusalSchema,
  type AccountDeletionRequestBody,
  isAccountDeletionRefusalCode,
} from '@inkeep/openknowledge-core/cloud-account-deletion';
import { CONTROL_PLANE_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/cloud-constants';
import { queryOptions } from '@tanstack/react-query';
import { answerIssueFields } from '@/lib/public-api-failure';
import { toDate } from '@/lib/time';
import { configuredClients } from './clients/installed-clients';
import { accountQueryPrefix } from './query-client';

export type { AccountDeletionBlocker, AccountDeletionPreview };

export interface AccountDeletionSession {
  readonly accountId: string;
  readonly handlesAccountAnswer: (response: Response) => boolean;
}

export type AccountDeletionCodeOutcome =
  | { readonly kind: 'sent'; readonly expiresAt: string | null }
  | { readonly kind: 'blocked'; readonly preview: AccountDeletionPreview }
  | { readonly kind: 'too-many-codes'; readonly retryAt: string }
  | { readonly kind: 'not-sent' }
  | { readonly kind: 'account-answer-handled' };

export type AccountDeletionOutcome =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'wrong-code' }
  | { readonly kind: 'too-many-attempts' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'too-many-tries'; readonly retryAt: string }
  | { readonly kind: 'changed'; readonly preview: AccountDeletionPreview }
  | { readonly kind: 'blocked'; readonly preview: AccountDeletionPreview }
  | { readonly kind: 'busy' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'account-answer-handled' };

export class AccountDeletionPreviewUnavailable extends Error {
  override name = 'AccountDeletionPreviewUnavailable';
}

interface Refusal {
  readonly code: AccountDeletionRefusalCode | null;
  readonly receivedCode: string;
  readonly preview: AccountDeletionPreview | null;
  readonly retryAt: string | null;
}

function send(accountId: string, path: string, init: RequestInit = {}): Promise<Response> {
  const { cloudServer } = configuredClients();
  const { transport } = configuredClients().account({ server: cloudServer, accountId });
  return transport.fetch(new URL(path, transport.origin), {
    ...init,
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
  });
}

function post(accountId: string, path: string, body: unknown): Promise<Response | null> {
  return send(accountId, path, {
    method: 'POST',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CONTROL_PLANE_CLIENT_TIMEOUT_MS),
  }).catch((error: unknown) => {
    console.warn('[account-deletion] request failed', { path, error });
    return null;
  });
}

function apiTime(value: string | undefined): string | null {
  return toDate(value) === null ? null : (value ?? null);
}

function previewOf(path: string, response: Response, body: unknown): AccountDeletionPreview | null {
  const parsed = AccountDeletionPreviewSchema.safeParse(body);
  if (!parsed.success) {
    console.warn('[account-deletion] preview not understood', {
      path,
      status: response.status,
      requestId: response.headers.get('x-request-id'),
      fields: answerIssueFields(parsed.error.issues),
    });
    return null;
  }
  const receivedReasons = parsed.data.blockers.flatMap((blocker) =>
    blocker.reason === 'unrecognized' ? [blocker.receivedReason] : [],
  );
  if (receivedReasons.length > 0)
    console.warn('[account-deletion] blocker not understood', {
      path,
      receivedReasons,
      requestId: response.headers.get('x-request-id'),
    });
  return parsed.data;
}

async function refusalOf(path: string, response: Response): Promise<Refusal | null> {
  const parsed = AccountDeletionRefusalSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return null;
  return {
    code: isAccountDeletionRefusalCode(parsed.data.code) ? parsed.data.code : null,
    receivedCode: parsed.data.code,
    preview:
      parsed.data.preview === undefined ? null : previewOf(path, response, parsed.data.preview),
    retryAt: apiTime(parsed.data.retryAt),
  };
}

function warnUnmapped(path: string, response: Response, refusal: Refusal | null): void {
  console.warn('[account-deletion] answer not understood', {
    path,
    status: response.status,
    code: refusal?.receivedCode ?? null,
    requestId: response.headers.get('x-request-id'),
  });
}

export function accountDeletionPreviewOptions(session: AccountDeletionSession) {
  return queryOptions({
    queryKey: [accountQueryPrefix(session.accountId), 'account-deletion-preview'] as const,
    queryFn: async ({ signal }) => {
      const path = ACCOUNT_DELETION_ROUTES.preview.path;
      const response = await send(session.accountId, path, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(CONTROL_PLANE_CLIENT_TIMEOUT_MS)]),
      });
      session.handlesAccountAnswer(response);
      const requestId = response.headers.get('x-request-id');
      if (!response.ok)
        throw new AccountDeletionPreviewUnavailable(
          `Preview answered ${response.status} (request ${requestId})`,
        );
      const preview = previewOf(path, response, await response.json().catch(() => null));
      if (preview === null)
        throw new AccountDeletionPreviewUnavailable(
          `Preview answered ${response.status} with a body that does not parse (request ${requestId})`,
        );
      return preview;
    },
    networkMode: 'offlineFirst',
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    meta: { diagnostic: 'account-deletion-preview' },
  });
}

export async function sendAccountDeletionCode(
  session: AccountDeletionSession,
): Promise<AccountDeletionCodeOutcome> {
  const path = ACCOUNT_DELETION_ROUTES.sendCode.path;
  const response = await post(session.accountId, path, {});
  if (response === null) return { kind: 'not-sent' };
  if (response.ok) {
    const sent = AccountDeletionCodeSentSchema.safeParse(await response.json().catch(() => null));
    return { kind: 'sent', expiresAt: sent.success ? apiTime(sent.data.expiresAt) : null };
  }
  if (session.handlesAccountAnswer(response)) return { kind: 'account-answer-handled' };
  const refusal = await refusalOf(path, response);
  switch (refusal?.code) {
    case 'account_deletion_blocked':
      if (refusal.preview !== null) return { kind: 'blocked', preview: refusal.preview };
      break;
    case 'rate_limited':
      if (refusal.retryAt !== null) return { kind: 'too-many-codes', retryAt: refusal.retryAt };
      break;
    case 'email_unavailable':
      return { kind: 'not-sent' };
  }
  warnUnmapped(path, response, refusal);
  return { kind: 'not-sent' };
}

export async function requestAccountDeletion(
  session: AccountDeletionSession,
  input: AccountDeletionRequestBody,
): Promise<AccountDeletionOutcome> {
  const path = ACCOUNT_DELETION_ROUTES.request.path;
  const response = await post(session.accountId, path, input);
  if (response === null) return { kind: 'unconfirmed' };
  if (response.status === 202) return { kind: 'deleted' };
  if (session.handlesAccountAnswer(response)) return { kind: 'account-answer-handled' };
  const refusal = await refusalOf(path, response);
  switch (refusal?.code) {
    case 'invalid_code':
      return { kind: 'wrong-code' };
    case 'too_many_attempts':
      return { kind: 'too-many-attempts' };
    case 'code_expired':
      return { kind: 'expired' };
    case 'busy':
      return { kind: 'busy' };
    case 'preview_changed':
      if (refusal.preview !== null) return { kind: 'changed', preview: refusal.preview };
      break;
    case 'account_deletion_blocked':
      if (refusal.preview !== null) return { kind: 'blocked', preview: refusal.preview };
      break;
    case 'rate_limited':
      if (refusal.retryAt !== null) return { kind: 'too-many-tries', retryAt: refusal.retryAt };
      break;
  }
  warnUnmapped(path, response, refusal);
  return refusal === null && response.status >= 500 && response.status !== 503
    ? { kind: 'unconfirmed' }
    : { kind: 'failed' };
}
