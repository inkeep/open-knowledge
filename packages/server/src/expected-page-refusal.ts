import { HocuspocusAuthRejection } from './auth-token-schema.ts';
import { getLogger } from './runtime-logger.ts';

export function refuseExpectedPage(reason: 'doc-deleted' | 'doc-lineage-mismatch'): never;
export function refuseExpectedPage(reason: 'rename-redirect', redirectTarget: string): never;
export function refuseExpectedPage(
  reason: 'doc-deleted' | 'doc-lineage-mismatch' | 'rename-redirect',
  redirectTarget?: string,
): never {
  const rejection = new HocuspocusAuthRejection(reason, '', redirectTarget);
  try {
    getLogger('brain').info({ reason }, 'Page connection refused');
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    rejection.message = `Failed to log page refusal: ${detail}`;
    rejection.cause = cause;
  }
  throw rejection;
}
