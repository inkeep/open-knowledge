import type { MeasureUsage } from '@inkeep/openknowledge-core/public-api';
import { useEffect, useSyncExternalStore } from 'react';
import {
  brainCan,
  getBrowserBrainEditAccess,
  getBrowserBrainPrincipalReply,
  isCloudHost,
  publicApiBrainId,
  subscribeBrowserBrain,
} from '@/lib/brain-capabilities';
import { forgetBrainCapacityWarningDismissal } from '@/lib/brain-capacity-dismissal';
import { useBrainStorageFull } from '@/lib/brain-storage-store';
import { defineResource, useResource } from '@/lib/data/resource';
import { v1 } from '@/lib/data/sources';

export type CapacityNotice =
  | { readonly kind: 'warning'; readonly percent: number }
  | { readonly kind: 'full' };

const FULL: CapacityNotice = { kind: 'full' };

export function capacityPercent(used: number, limit: number): number {
  return Math.min(99, Math.floor((used * 100) / limit));
}

export function capacityNotice(
  database: MeasureUsage | undefined,
  refusedForStorage: boolean,
): CapacityNotice | null {
  if (database?.status === 'over' || refusedForStorage) return FULL;
  if (database?.status !== 'near' || database.limit === null) return null;
  return { kind: 'warning', percent: capacityPercent(database.used, database.limit) };
}

const brainUsage = defineResource({
  name: 'brain-usage',
  version: 2,
  scope: 'account',
  channels: ['capacity'],
  source: v1(
    (api) => api.brains.get,
    (_connection, brainId: string) => ({ brainId, includeUsage: true }),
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
  const brainId = publicApiBrainId();
  const brain = useResource(brainUsage, { enabled: editor && brainId !== null }, brainId ?? '');
  const database = brain?.kind === 'cloud' ? brain.usage?.databaseStorage : undefined;
  const answered = editor ? database?.status : undefined;
  useEffect(() => {
    if (answered === 'within' || answered === 'over') forgetBrainCapacityWarningDismissal();
  }, [answered]);
  return editor ? capacityNotice(database, refusedForStorage) : null;
}

export function useBrainCapacityFull(): boolean {
  return useBrainCapacityNotice()?.kind === 'full';
}
