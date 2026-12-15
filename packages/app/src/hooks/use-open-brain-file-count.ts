import { useSyncExternalStore } from 'react';
import { getPageListCache, subscribePageListCache } from '@/editor/page-list-cache';
import { subscribeBrainDirectoryScope } from '@/lib/brain-directory-scope';
import { type ShownBrain, useShownBrain } from '@/lib/brain-scope';
import { countListedEntries } from '@/lib/onboarding-document-count';

export type OpenBrainPlace =
  | { readonly kind: 'local' }
  | { readonly kind: 'cloud'; readonly workspaceId: string };

function subscribeOpenBrainListing(onChange: () => void): () => void {
  const stopListing = subscribePageListCache(onChange);
  const stopScope = subscribeBrainDirectoryScope(onChange);
  return () => {
    stopListing();
    stopScope();
  };
}

function confirmedEntryCount(): number | null {
  const listing = getPageListCache();
  return listing?.confirmed === true ? countListedEntries(listing) : null;
}

function subscribeToNothing(): () => void {
  return () => {};
}

function noCount(): null {
  return null;
}

export function isOpenBrainIn(shown: ShownBrain | null, place: OpenBrainPlace): boolean {
  if (shown === null || shown.kind !== place.kind) return false;
  return (
    shown.kind === 'local' ||
    (place.kind === 'cloud' && shown.brain.workspaceId === place.workspaceId)
  );
}

export function useOpenBrainFileCount({
  place,
  enabled,
}: {
  place: OpenBrainPlace;
  enabled: boolean;
}): number | null {
  const shown = useShownBrain();
  const watching = enabled && isOpenBrainIn(shown, place);
  const read = watching ? confirmedEntryCount : noCount;
  return useSyncExternalStore(
    watching ? subscribeOpenBrainListing : subscribeToNothing,
    read,
    read,
  );
}
