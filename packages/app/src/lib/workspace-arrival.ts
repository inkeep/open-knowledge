import { workspacePathById } from '@inkeep/openknowledge-core/notifications-api';

export const ARRIVAL_REASONS = ['created', 'joined', 'invited'] as const;

export type ArrivalReason = (typeof ARRIVAL_REASONS)[number];

function isArrivalReason(value: unknown): value is ArrivalReason {
  return ARRIVAL_REASONS.some((reason) => reason === value);
}

export function workspaceArrivalPath(workspaceId: string, reason: ArrivalReason): string {
  return `${workspacePathById(workspaceId)}?arrival=${reason}`;
}

export function readArrivalReason(search: Readonly<Record<string, unknown>>): ArrivalReason | null {
  if (isArrivalReason(search.arrival)) return search.arrival;
  return search.invitationAccepted === true ? 'invited' : null;
}
