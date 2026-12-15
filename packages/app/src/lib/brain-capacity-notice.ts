import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { BRAIN_SPACE_STATES } from '@inkeep/openknowledge-core/public-api-values';
import { useEffect, useSyncExternalStore } from 'react';
import {
  brainCan,
  getBrowserBrainEditAccess,
  getBrowserBrainPrincipalReply,
  isCloudHost,
  subscribeBrowserBrain,
} from '@/lib/brain-capabilities';
import { forgetBrainCapacityWarningDismissal } from '@/lib/brain-capacity-dismissal';
import { useBrainStorageFull } from '@/lib/brain-storage-store';
import { defineResource, useResource } from '@/lib/data/resource';
import { v1 } from '@/lib/data/sources';

export type BrainSpace = Awaited<ReturnType<PublicApiClient['brains']['space']['get']>>;

export type CapacityNotice =
  | { readonly kind: 'warning'; readonly percent: number }
  | { readonly kind: 'full' };

const FULL: CapacityNotice = { kind: 'full' };

type KnownSpaceState = (typeof BRAIN_SPACE_STATES)[number];

function knownSpaceState(state: string): KnownSpaceState | undefined {
  return BRAIN_SPACE_STATES.find((known) => known === state);
}

export function capacityPercent(usedBytes: number, stopBytes: number): number {
  return Math.min(99, Math.floor((usedBytes * 100) / stopBytes));
}

function warningNotice(space: BrainSpace): CapacityNotice | null {
  return space.stopBytes == null
    ? null
    : { kind: 'warning', percent: capacityPercent(space.usedBytes, space.stopBytes) };
}

export function capacityNotice(
  space: BrainSpace | undefined,
  refusedForStorage: boolean,
): CapacityNotice | null {
  if (space === undefined) return refusedForStorage ? FULL : null;
  switch (knownSpaceState(space.state)) {
    case 'full':
      return FULL;
    case 'near_full':
    case undefined:
      return warningNotice(space);
    case 'ok':
      return null;
  }
}

const brainSpace = defineResource({
  name: 'project-space',
  version: 1,
  scope: 'project',
  channels: ['capacity'],
  source: v1(
    (api) => api.brains.space.get,
    ({ brainId }) => ({ brainId }),
  ),
});

function isKnownCloudEditor(): boolean {
  if (!isCloudHost()) return false;
  const principal = getBrowserBrainPrincipalReply();
  return (
    principal !== null &&
    brainCan(principal.capabilities, 'edit') &&
    getBrowserBrainEditAccess().kind === 'editable'
  );
}

function useIsKnownCloudEditor(): boolean {
  return useSyncExternalStore(subscribeBrowserBrain, isKnownCloudEditor, () => false);
}

export function useBrainCapacityNotice(): CapacityNotice | null {
  const editor = useIsKnownCloudEditor();
  const refusedForStorage = useBrainStorageFull();
  const space = useResource(brainSpace, { enabled: editor });
  const answered = editor ? space?.state : undefined;
  useEffect(() => {
    if (answered === 'ok' || answered === 'full') forgetBrainCapacityWarningDismissal();
  }, [answered]);
  return editor ? capacityNotice(space, refusedForStorage) : null;
}

export function useBrainCapacityFull(): boolean {
  return useBrainCapacityNotice()?.kind === 'full';
}
