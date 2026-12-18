import {
  CLOUD_AUTH_ERROR,
  COLLABORATION_REJECTION,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core';
import { z } from 'zod';

export const CollaborationRoleHintSchema = z.enum(['page', 'live-embed']);

const OptionalClaimText = z.string().max(4096).optional();

export const HocuspocusAuthTokenSchema = z
  .object({
    principalId: OptionalClaimText,
    tabSessionId: z.string().max(200).optional(),
    expectedBrainId: OptionalClaimText,
    expectedServerInstanceId: OptionalClaimText,
    expectedDocLineageEpoch: OptionalClaimText,
    expectedDocumentId: OptionalClaimText,
    clientProtocolVersion: z.number().optional(),
    clientFragmentFormat: z.number().optional(),
    clientRuntimeVersion: OptionalClaimText,
    clientConnectionType: OptionalClaimText.catch('invalid'),
    collaborationRoleHint: CollaborationRoleHintSchema.optional().catch(undefined),
    understandsPageOpenLimit: z.boolean().optional(),
  })
  .loose();

export type HocuspocusAuthToken = z.infer<typeof HocuspocusAuthTokenSchema>;

export { LINEAGE_EPOCH_KEY };

export const HOCUSPOCUS_AUTH_REJECTION_REASONS = [
  'brain-mismatch',
  'server-instance-mismatch',
  'rename-redirect',
  'doc-deleted',
  'doc-lineage-mismatch',
  'client-outdated',
  CLOUD_AUTH_ERROR.principalMismatch,
  COLLABORATION_REJECTION.temporarilyUnavailable,
  COLLABORATION_REJECTION.documentNotText,
  COLLABORATION_REJECTION.editAccessRequired,
  COLLABORATION_REJECTION.projectOpenFailed,
] as const;
export type HocuspocusAuthRejectionReason = (typeof HOCUSPOCUS_AUTH_REJECTION_REASONS)[number];

export function isHocuspocusAuthRejectionReason(
  reason: string,
): reason is HocuspocusAuthRejectionReason {
  return (HOCUSPOCUS_AUTH_REJECTION_REASONS as readonly string[]).includes(reason);
}

const WIRE_PAYLOAD_SEPARATOR = ':';

export function formatAuthRejectionWire(
  kind: HocuspocusAuthRejectionReason,
  payload?: string,
): string {
  if (typeof payload !== 'string' || payload.length === 0) return kind;
  return `${kind}${WIRE_PAYLOAD_SEPARATOR}${payload}`;
}

export function parseAuthRejectionWire(wire: string): {
  kind: HocuspocusAuthRejectionReason | null;
  payload: string | undefined;
} {
  if (wire.length === 0) return { kind: null, payload: undefined };
  const colonIdx = wire.indexOf(WIRE_PAYLOAD_SEPARATOR);
  const candidateKind = colonIdx === -1 ? wire : wire.slice(0, colonIdx);
  if (!isHocuspocusAuthRejectionReason(candidateKind)) {
    return { kind: null, payload: undefined };
  }
  if (colonIdx === -1) {
    return { kind: candidateKind, payload: undefined };
  }
  const rawPayload = wire.slice(colonIdx + 1);
  return {
    kind: candidateKind,
    payload: rawPayload.length > 0 ? rawPayload : undefined,
  };
}

export class HocuspocusAuthCancellation extends Error {
  readonly reason = 'cancelled';

  constructor() {
    super();
    this.name = 'HocuspocusAuthCancellation';
  }
}

export class HocuspocusAuthRejection extends Error {
  readonly kind: HocuspocusAuthRejectionReason;
  readonly payload: string | undefined;
  readonly reason: string;

  constructor(kind: HocuspocusAuthRejectionReason, message: string, payload?: string) {
    super(message);
    this.name = 'HocuspocusAuthRejection';
    this.kind = kind;
    this.payload = typeof payload === 'string' && payload.length > 0 ? payload : undefined;
    this.reason = formatAuthRejectionWire(kind, this.payload);
  }
}

export function parseHocuspocusAuthToken(
  tokenStr: string | undefined | null,
): HocuspocusAuthToken | undefined {
  if (typeof tokenStr !== 'string' || tokenStr.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(tokenStr);
  } catch {
    return undefined;
  }
  const result = HocuspocusAuthTokenSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}
