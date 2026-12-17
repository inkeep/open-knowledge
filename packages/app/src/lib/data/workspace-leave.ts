import {
  can,
  decodeRefusal,
  type PublicApiOutputs,
  REASON,
  readWorkspaceLeaveCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import type { KnownWorkspace } from '@/lib/data/settings-reads';

import { readLandedSince, type ServerReadOrder } from './query-client';

type WorkspaceCapabilities = KnownWorkspace['capabilities'];
type ListedBrain = PublicApiOutputs['brains']['list']['items'][number];

export interface SoleOwnedBrain {
  readonly brainId: string;
  readonly name: string;
}

export type LeaveRefusalReason =
  | { readonly kind: 'last-owner' }
  | { readonly kind: 'last-brain-owner'; readonly brains: readonly SoleOwnedBrain[] }
  | { readonly kind: 'brain-access-blocked' }
  | { readonly kind: 'unspecified' };

export type LeaveStanding = { readonly kind: 'allowed' } | LeaveRefusalReason;

export function classifyLeaveRefusal(refusal: unknown): LeaveRefusalReason {
  const decoded = decodeRefusal(refusal);
  switch (decoded.reason) {
    case REASON.last_owner:
      return { kind: 'last-owner' };
    case REASON.last_brain_owner:
      return { kind: 'last-brain-owner', brains: decoded.brains };
    case REASON.brain_access_blocked:
      return { kind: 'brain-access-blocked' };
    default:
      return { kind: 'unspecified' };
  }
}

type LeaveListedBrain = Pick<ListedBrain, 'id' | 'name' | 'owners'>;

function soleOwnedBrains(
  accountId: string,
  brains: readonly LeaveListedBrain[],
): readonly SoleOwnedBrain[] {
  return brains
    .filter((brain) => brain.owners.length === 1 && brain.owners[0].id === accountId)
    .map((brain) => ({ brainId: brain.id, name: brain.name }));
}

export function classifyLeave(
  capabilities: WorkspaceCapabilities,
  accountId: string,
  brains: readonly LeaveListedBrain[],
): LeaveStanding {
  const read = readWorkspaceLeaveCapabilities(capabilities);
  if (can(read, 'leave')) return { kind: 'allowed' };
  const reasons = whyNot(read, 'leave');
  if (reasons.includes(REASON.last_owner)) return { kind: 'last-owner' };
  if (reasons.includes(REASON.last_brain_owner))
    return { kind: 'last-brain-owner', brains: soleOwnedBrains(accountId, brains) };
  return { kind: 'unspecified' };
}

export interface LeaveReads {
  readonly workspace: ServerReadOrder | undefined;
  readonly brains: ServerReadOrder | undefined;
}

export type LeaveEvent =
  | {
      readonly kind: 'refused';
      readonly refusal: LeaveRefusalReason;
      readonly at: ServerReadOrder;
    }
  | ({ readonly kind: 'handed-over' } & HandedOver);

export interface HandedOver<Brain extends SoleOwnedBrain = SoleOwnedBrain> {
  readonly resolved: readonly (Brain & { readonly at: ServerReadOrder })[];
  readonly granted: readonly Brain[];
}

export interface LeaveEvidence {
  readonly capabilities: WorkspaceCapabilities;
  readonly accountId: string;
  readonly listed: readonly LeaveListedBrain[] | undefined;
  readonly reads: LeaveReads;
  readonly events: readonly LeaveEvent[];
}

export function outstandingLeave({
  capabilities,
  accountId,
  listed,
  reads,
  events,
}: LeaveEvidence): LeaveStanding {
  const refusedAt = events.findLastIndex((event) => event.kind === 'refused');
  const last = events[refusedAt];
  const refused = last?.kind === 'refused' ? last : undefined;
  const fromList = classifyLeave(capabilities, accountId, listed ?? []);
  const standing =
    refused !== undefined && !readLandedSince(reads.workspace, refused.at)
      ? refused.refusal
      : fromList;
  if (standing.kind !== 'last-brain-owner') return standing;
  const handedOverAfter = (brainId: string, index: number) =>
    events.some(
      (event, at) =>
        at > index &&
        event.kind === 'handed-over' &&
        event.resolved.some((brain) => brain.brainId === brainId),
    );
  const handedOverSinceRead = (brainId: string) =>
    events.some(
      (event) =>
        event.kind === 'handed-over' &&
        event.resolved.some(
          (brain) => brain.brainId === brainId && !readLandedSince(reads.brains, brain.at),
        ),
    );
  const named = refused?.refusal.kind === 'last-brain-owner' ? refused.refusal.brains : undefined;
  const listNewer =
    refused === undefined || (listed !== undefined && readLandedSince(reads.brains, refused.at));
  const listedIds = new Set((listed ?? []).map((brain) => brain.id));
  const fromRefusal = (named ?? []).filter(
    (brain) =>
      !handedOverAfter(brain.brainId, refusedAt) && (!listNewer || !listedIds.has(brain.brainId)),
  );
  const fromListing =
    named === undefined || listNewer
      ? soleOwnedBrains(accountId, listed ?? []).filter(
          (brain) => !handedOverSinceRead(brain.brainId),
        )
      : [];
  return {
    kind: 'last-brain-owner',
    brains: [
      ...new Map([...fromListing, ...fromRefusal].map((brain) => [brain.brainId, brain])).values(),
    ],
  };
}

export function savedHandovers(events: readonly LeaveEvent[]): readonly SoleOwnedBrain[] {
  return [
    ...new Map(
      events.flatMap((event) =>
        event.kind === 'handed-over'
          ? event.granted.map((brain) => [brain.brainId, brain] as const)
          : [],
      ),
    ).values(),
  ];
}

export type LeaveDialog =
  | { readonly kind: 'confirm' }
  | { readonly kind: 'refusal'; readonly refusal: LeaveRefusalReason };

function sameRefusal(a: LeaveRefusalReason, b: LeaveRefusalReason): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== 'last-brain-owner' || b.kind !== 'last-brain-owner') return true;
  return (
    a.brains.length === b.brains.length &&
    a.brains.every(
      (brain, index) =>
        brain.brainId === b.brains[index]?.brainId && brain.name === b.brains[index]?.name,
    )
  );
}

export function followLeaveStanding(
  current: LeaveDialog | null,
  standing: LeaveStanding,
): LeaveDialog {
  if (standing.kind !== 'allowed')
    return current?.kind === 'refusal' && sameRefusal(current.refusal, standing)
      ? current
      : { kind: 'refusal', refusal: standing };
  return current ?? { kind: 'confirm' };
}
