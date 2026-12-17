import { DESKTOP_PRODUCTS, ISOLATED_PROFILE } from '../constants/product.ts';
import { isEmailAddress } from '../public-api/string-formats.ts';

export const CLOUD_KEYRING_SERVICE = (
  ISOLATED_PROFILE ? DESKTOP_PRODUCTS.cloud : DESKTOP_PRODUCTS.stable
).signInKeyringService;

interface StoredCloudSession {
  readonly cookieName: string;
  readonly token: string;
  readonly expiresAt: number;
}

interface StoredCloudAccessToken {
  readonly token: string;
  readonly expiresAt: number;
}

export interface StoredSignIn {
  readonly pendingRevocation?: never;
  /** STOP: nullable on purpose — a refused id is cleared here, and such a record is still usable, not missing. */
  readonly clientId: string | null;
  readonly refreshToken: string | null;
  readonly session: StoredCloudSession | null;
  readonly accessToken: StoredCloudAccessToken | null;
  readonly accountId: string;
  readonly accountEmail: string | null;
}

export interface StoredPendingRevocation {
  readonly pendingRevocation: { readonly endpoint: string | null };
  readonly clientId: string | null;
  readonly refreshToken: string | null;
  readonly session: null;
  readonly accessToken: null;
  readonly accountId?: never;
  readonly accountEmail?: never;
}

export type StoredCloudCredential = StoredSignIn | StoredPendingRevocation;

export function credentialAccount(issuer: string, brainUrl: string): string {
  return `${issuer}|${brainUrl}`;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parsePendingRevocation(
  pending: unknown,
  clientId: string | null,
  refreshToken: string | null,
): StoredPendingRevocation | null {
  if (typeof pending !== 'object' || pending === null || !('endpoint' in pending)) return null;
  const { endpoint } = pending;
  if (endpoint !== null && typeof endpoint !== 'string') return null;
  if (!clientId && !refreshToken) return null;
  return {
    pendingRevocation: { endpoint },
    clientId,
    refreshToken,
    session: null,
    accessToken: null,
  };
}

export function parseStoredCredential(raw: string): StoredCloudCredential | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;

  const clientId = asNonEmptyString(record.clientId);
  const refreshToken = asNonEmptyString(record.refreshToken);
  if (record.pendingRevocation !== undefined)
    return parsePendingRevocation(record.pendingRevocation, clientId, refreshToken);

  const sessionRaw = record.session;
  let session: StoredCloudSession | null = null;
  if (typeof sessionRaw === 'object' && sessionRaw !== null) {
    const s = sessionRaw as Record<string, unknown>;
    const cookieName = asNonEmptyString(s.cookieName);
    const token = asNonEmptyString(s.token);
    const expiresAt = asNumber(s.expiresAt);
    if (cookieName && token && expiresAt !== null) session = { cookieName, token, expiresAt };
  }

  const accessRaw = record.accessToken;
  let accessToken: StoredCloudAccessToken | null = null;
  if (typeof accessRaw === 'object' && accessRaw !== null) {
    const a = accessRaw as Record<string, unknown>;
    const token = asNonEmptyString(a.token);
    const expiresAt = asNumber(a.expiresAt);
    if (token && expiresAt !== null) accessToken = { token, expiresAt };
  }

  if (!clientId && !refreshToken && !session && !accessToken) return null;
  const accountId = asNonEmptyString(record.accountId);
  if (!accountId) return null;

  const email = asNonEmptyString(record.accountEmail);
  return {
    clientId,
    refreshToken,
    session,
    accessToken,
    accountId,
    accountEmail: email !== null && isEmailAddress(email) ? email : null,
  };
}
