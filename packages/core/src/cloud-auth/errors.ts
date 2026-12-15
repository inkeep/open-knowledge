import { z } from 'zod';

export const CloudAuthErrorCodeSchema = z.enum([
  'invalid-link',
  'discovery-failed',
  'issuer-rejected',
  'sign-in-cancelled',
  'sign-in-timeout',
  'sign-in-failed',
  'sign-in-required',
  'client-invalid',
  'token-refresh-failed',
  'refresh-token-invalid',
  'credential-rejected',
  'session-exchange-failed',
  'access-revoked',
  'brain-setting-up',
  'cloud-unreachable',
  'cloud-incompatible',
  'account-deactivated',
]);
export type CloudAuthErrorCode = z.infer<typeof CloudAuthErrorCodeSchema>;

const CREDENTIAL_LOSS_CODES = [
  'client-invalid',
  'refresh-token-invalid',
  'credential-rejected',
] as const satisfies readonly CloudAuthErrorCode[];

type CredentialLossCode = (typeof CREDENTIAL_LOSS_CODES)[number];

export function isCredentialLossCode(code: string): code is CredentialLossCode {
  return CREDENTIAL_LOSS_CODES.some((candidate) => candidate === code);
}

export function requiresCloudSignIn(code: string): code is CredentialLossCode | 'sign-in-required' {
  return code === 'sign-in-required' || isCredentialLossCode(code);
}

export class CloudAuthError extends Error {
  readonly code: CloudAuthErrorCode;
  readonly unreachable: boolean;

  constructor(code: CloudAuthErrorCode, message: string, options: { unreachable?: boolean } = {}) {
    super(message);
    this.name = 'CloudAuthError';
    this.code = code;
    this.unreachable = options.unreachable === true;
  }
}

function isCloudAuthError(value: unknown): value is CloudAuthError {
  return value instanceof CloudAuthError;
}

export function isCloudUnreachableError(value: unknown): boolean {
  return isCloudAuthError(value) && value.unreachable;
}

export function describeCloudError(value: unknown): { code: string; message: string } {
  if (isCloudAuthError(value)) return { code: value.code, message: value.message };
  if (value instanceof Error) return { code: 'sign-in-failed', message: value.message };
  return { code: 'sign-in-failed', message: String(value) };
}

export class CloudCredentialPersistencePendingError extends Error {
  constructor() {
    super(
      'The newest sign-in could not be saved. Credential storage must recover before retrying.',
    );
    this.name = 'CloudCredentialPersistencePendingError';
  }
}

export class CloudCredentialPersistenceCorruptError extends Error {
  constructor() {
    super('The credential persistence journal is corrupt.');
    this.name = 'CloudCredentialPersistenceCorruptError';
  }
}
