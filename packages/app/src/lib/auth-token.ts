import type { HocuspocusAuthToken, HocuspocusAuthTokenSchema } from '@inkeep/openknowledge-server';
import { browserClientVersionTokenFields } from './client-version';

type RoleHint = NonNullable<HocuspocusAuthToken['collaborationRoleHint']>;
type Claim = Omit<
  Pick<HocuspocusAuthToken, keyof typeof HocuspocusAuthTokenSchema.shape>,
  'collaborationRoleHint'
> & { collaborationRoleHint?: never };

export function serializeAuthToken(role: RoleHint | null, claim: Claim = {}): string {
  return JSON.stringify({ ...claim, collaborationRoleHint: role ?? undefined });
}

export function withExpectedBrainId(token: string | null | undefined, brainId: string): string {
  const claim: unknown = token ? JSON.parse(token) : {};
  if (claim === null || typeof claim !== 'object' || Array.isArray(claim))
    throw new Error('Collaboration authentication token must be an object');
  return JSON.stringify({ ...claim, expectedBrainId: brainId });
}

type PageClaim = {
  readonly [Field in 'expectedDocLineageEpoch' | 'expectedDocumentId']?: Claim[Field] | null;
};

export function buildAuthToken(
  role: RoleHint | null,
  tabIdentity: { principalId: string; tabSessionId: string } | null,
  expectedServerInstanceId: string | null,
  { expectedDocLineageEpoch, expectedDocumentId }: PageClaim = {},
): string {
  const claim: Claim = {
    ...browserClientVersionTokenFields(),
    understandsPageOpenLimit: true,
  };
  if (tabIdentity !== null) {
    claim.principalId = tabIdentity.principalId;
    claim.tabSessionId = tabIdentity.tabSessionId;
  }
  if (expectedServerInstanceId !== null && expectedServerInstanceId.length > 0) {
    claim.expectedServerInstanceId = expectedServerInstanceId;
  }
  if (expectedDocLineageEpoch) {
    claim.expectedDocLineageEpoch = expectedDocLineageEpoch;
  }
  if (expectedDocumentId) {
    claim.expectedDocumentId = expectedDocumentId;
  }
  return serializeAuthToken(role, claim);
}
