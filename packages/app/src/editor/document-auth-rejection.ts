import {
  CLOUD_AUTH_ERROR,
  COLLABORATION_REJECTION,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import type { HocuspocusAuthRejectionReason } from '@inkeep/openknowledge-server';

const reasons = [
  'brain-mismatch',
  CLOUD_AUTH_ERROR.principalMismatch,
  'server-instance-mismatch',
  'rename-redirect',
  'doc-deleted',
  'doc-lineage-mismatch',
  'client-outdated',
  COLLABORATION_REJECTION.temporarilyUnavailable,
  COLLABORATION_REJECTION.documentNotText,
  COLLABORATION_REJECTION.editAccessRequired,
  COLLABORATION_REJECTION.projectOpenFailed,
] as const satisfies readonly HocuspocusAuthRejectionReason[];
type MissingReason = Exclude<HocuspocusAuthRejectionReason, (typeof reasons)[number]>;
const complete: MissingReason extends never ? true : never = true;
void complete;

export function parseDocumentAuthRejection(reason: string): {
  kind: HocuspocusAuthRejectionReason;
  payload: string | undefined;
} | null {
  const separator = reason.indexOf(':');
  const candidate = separator === -1 ? reason : reason.slice(0, separator);
  const kind = reasons.find((known) => known === candidate);
  if (kind === undefined) return null;
  const payload = separator === -1 ? '' : reason.slice(separator + 1);
  return { kind, payload: payload.length === 0 ? undefined : payload };
}
