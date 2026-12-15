import type { AuthenticatedCaller } from '@inkeep/openknowledge-core/cloud-auth';
import type { BrainPermissionAccess } from '../brain-action-authority.ts';
export type PrincipalId = string;

export interface ResolvedPrincipal {
  readonly id: PrincipalId;

  readonly displayName?: string;
  readonly displayEmail?: string;
  readonly displayImage?: string;

  readonly sessionId?: string;

  readonly source: string;
}

export function principalDisplayName(
  principal: Pick<ResolvedPrincipal, 'id' | 'displayName' | 'displayEmail'>,
): string {
  const present = (value: string | undefined): value is string =>
    value !== undefined && value.trim() !== '';
  if (present(principal.displayName)) return principal.displayName;
  if (present(principal.displayEmail)) return principal.displayEmail;
  return principal.id;
}

export interface IdentityEvidence {
  readonly transport: 'http' | 'ws';

  readonly headers: Readonly<Record<string, string>>;

  readonly tokenCredential?: string;
}

export function bearerFromHeaders(headers: Readonly<Record<string, string>>): string | undefined {
  const value = headers.authorization;
  if (value === undefined) return undefined;
  return value.toLowerCase().startsWith('bearer ') ? value.slice(7).trim() : undefined;
}

export interface ResolvedClient {
  readonly id: string;
  readonly displayName?: string;
  readonly grantType?: string;
  readonly signIn?: { readonly sessionId: string; readonly resource: string };
  readonly via?: 'cloud_mcp';
  readonly firstParty?: true;
  readonly mcpClientName?: string;
  readonly scopes?: readonly string[];
  readonly tokenFingerprint?: string;
  readonly tokenIssuedAt?: number;
  readonly tokenExpiresAt?: number;
}

export type PrincipalResolution =
  | {
      readonly outcome: 'resolved';
      readonly principal: ResolvedPrincipal;
      readonly client?: ResolvedClient;
    }
  | { readonly outcome: 'anonymous'; readonly reason: 'no-credential' | 'channel-not-handled' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'unknown-credential' | 'malformed-credential';
    }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export type ResolvedPrincipalResolution = Extract<PrincipalResolution, { outcome: 'resolved' }>;

export interface RequestPrincipalBindings {
  readonly actionAccess?: BrainPermissionAccess;
  readonly actionRefusal?: (
    error: unknown,
    context: { readonly requestId: string },
  ) => Response | undefined;
  readonly principal?: ResolvedPrincipalResolution;
}

export interface ConnectionPrincipal {
  readonly caller?: AuthenticatedCaller;
  readonly documentId?: string;
  readonly resolution: ResolvedPrincipalResolution;
  admit(): Promise<boolean>;
}

export interface PrincipalResolver {
  readonly name: string;
  resolve(evidence: IdentityEvidence): Promise<PrincipalResolution>;
}

export const LOCAL_PIN_PRINCIPAL_SOURCE = 'local-pin';

export function serverStampsPresence(principal: Pick<ResolvedPrincipal, 'source'>): boolean {
  return principal.source !== LOCAL_PIN_PRINCIPAL_SOURCE;
}

export function localPinResolver(
  getPrincipal: () => { readonly id: string; readonly displayName?: string } | null,
): PrincipalResolver {
  return {
    name: 'local-pin',
    async resolve() {
      const principal = getPrincipal();
      if (principal === null) return { outcome: 'anonymous', reason: 'no-credential' };
      return {
        outcome: 'resolved',
        principal: {
          id: principal.id,
          displayName: principal.displayName,
          source: LOCAL_PIN_PRINCIPAL_SOURCE,
        },
      };
    },
  };
}

export function directoryResolver(
  lookup: (token: string) => PrincipalId | null,
): PrincipalResolver {
  const resolveToken = (token: string): PrincipalResolution => {
    if (token.length === 0) return { outcome: 'refused', reason: 'malformed-credential' };
    const principal = lookup(token);
    if (principal === null) return { outcome: 'refused', reason: 'unknown-credential' };
    return {
      outcome: 'resolved',
      principal: {
        id: principal,
        source: 'credential-directory',
      },
    };
  };
  return {
    name: 'credential-directory',
    async resolve(evidence) {
      const token = evidence.tokenCredential ?? bearerFromHeaders(evidence.headers);
      if (token === undefined) return { outcome: 'anonymous', reason: 'channel-not-handled' };
      return resolveToken(token);
    },
  };
}
