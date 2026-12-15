import type { ThreadEvent } from './thread-protocol.ts';

export const ACP_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;

const UNREASONED_TIMEOUT_SLACK_MS = 1_000;

type PermissionRequestEvent = Extract<ThreadEvent, { kind: 'permission_request' }>;
type PermissionResolvedEvent = Extract<ThreadEvent, { kind: 'permission_resolved' }>;

export function permissionRequestExpired(
  request: Pick<PermissionRequestEvent, 'ts'>,
  resolution: Pick<PermissionResolvedEvent, 'optionId' | 'auto' | 'reason' | 'ts'>,
): boolean {
  if (resolution.reason !== undefined) return resolution.reason === 'timeout';
  return (
    resolution.optionId === null &&
    resolution.auto &&
    resolution.ts - request.ts >= ACP_PERMISSION_TIMEOUT_MS - UNREASONED_TIMEOUT_SLACK_MS
  );
}
