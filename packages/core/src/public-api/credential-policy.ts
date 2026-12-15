export const PUBLIC_API_SECURITY_SCHEME = 'OkOAuth';
export const FIRST_PARTY_SECURITY_SCHEME = 'OkFirstPartyOAuth';
export const BROWSER_SESSION_SECURITY_SCHEME = 'OkBrowserSession';
export const UPLOAD_PART_TOKEN_SECURITY_SCHEME = 'OkUploadPartToken';

export type CloudSecurityScheme =
  | typeof PUBLIC_API_SECURITY_SCHEME
  | typeof FIRST_PARTY_SECURITY_SCHEME
  | typeof BROWSER_SESSION_SECURITY_SCHEME
  | typeof UPLOAD_PART_TOKEN_SECURITY_SCHEME;

export const CREDENTIAL_POLICY_SCHEMES = {
  'api-client': [PUBLIC_API_SECURITY_SCHEME],
  'first-party-app': [FIRST_PARTY_SECURITY_SCHEME],
  'browser-session': [BROWSER_SESSION_SECURITY_SCHEME],
  'api-client-or-browser-session': [PUBLIC_API_SECURITY_SCHEME, BROWSER_SESSION_SECURITY_SCHEME],
  'api-client-or-upload-part-token': [
    PUBLIC_API_SECURITY_SCHEME,
    UPLOAD_PART_TOKEN_SECURITY_SCHEME,
  ],
  none: [],
} as const satisfies Record<string, readonly CloudSecurityScheme[]>;

export type CredentialPolicy = keyof typeof CREDENTIAL_POLICY_SCHEMES;

export type SignedInCredentialPolicy = Exclude<CredentialPolicy, 'none'>;

export type PresentedCredential =
  | 'browser-session'
  | 'first-party-token'
  | 'third-party-token'
  | 'internal-caller'
  | 'upload-part-token';

const ADMITTED = {
  'api-client': ['browser-session', 'first-party-token', 'third-party-token', 'internal-caller'],
  'first-party-app': ['browser-session', 'first-party-token'],
  'browser-session': ['browser-session'],
  'api-client-or-browser-session': [
    'browser-session',
    'first-party-token',
    'third-party-token',
    'internal-caller',
  ],
  'api-client-or-upload-part-token': [
    'browser-session',
    'first-party-token',
    'third-party-token',
    'internal-caller',
    'upload-part-token',
  ],
  none: [
    'browser-session',
    'first-party-token',
    'third-party-token',
    'internal-caller',
    'upload-part-token',
  ],
} as const satisfies Record<CredentialPolicy, readonly PresentedCredential[]>;

export function credentialPolicyAdmits(
  policy: CredentialPolicy,
  presented: PresentedCredential,
): boolean {
  return (ADMITTED[policy] as readonly PresentedCredential[]).includes(presented);
}

export function credentialPolicyDistinguishesTokenClients(policy: CredentialPolicy): boolean {
  return (
    credentialPolicyAdmits(policy, 'first-party-token') !==
    credentialPolicyAdmits(policy, 'third-party-token')
  );
}

export function credentialPolicySecurity(
  policy: CredentialPolicy,
): { readonly [scheme: string]: [] }[] {
  return CREDENTIAL_POLICY_SCHEMES[policy].map((scheme) => ({ [scheme]: [] }));
}
