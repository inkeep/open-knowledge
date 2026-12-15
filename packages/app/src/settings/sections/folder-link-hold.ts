import {
  type CloudFolderBindResult,
  type CloudFolderState,
  cloudFolderLinked,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';

export interface FolderView {
  readonly state: CloudFolderState | null;
}

export type FolderLinkOutcome =
  | { readonly kind: 'settled' }
  | { readonly kind: 'linked'; readonly folder: string }
  | { readonly kind: 'unlinked' };

export const FOLDER_LINK_CATCH_UP_MS = 10_000;

export const SETTLED: FolderLinkOutcome = { kind: 'settled' };
export const UNLINKED: FolderLinkOutcome = { kind: 'unlinked' };

export function linkedOutcome(result: CloudFolderBindResult): FolderLinkOutcome {
  return cloudFolderLinked(result) ? { kind: 'linked', folder: result.folder } : SETTLED;
}

export interface FolderLinkHold {
  readonly holding: boolean;
  readonly start: () => void;
  readonly settle: () => void;
  readonly track: <T>(
    call: () => Promise<T>,
    outcome: (answer: T) => FolderLinkOutcome,
  ) => Promise<T>;
}

function caughtUp(
  outcome: FolderLinkOutcome,
  live: FolderView | undefined,
  before: FolderView,
): boolean {
  switch (outcome.kind) {
    case 'settled':
      return true;
    case 'unlinked':
      return live !== undefined && live.state === null;
    case 'linked':
      return (
        live !== undefined &&
        live.state !== null &&
        (live.state.folder === outcome.folder || live.state.folder !== before.state?.folder)
      );
  }
}

async function answeredBy<T>(
  call: () => Promise<T>,
  outcome: (answer: T) => FolderLinkOutcome,
  answered: (outcome: FolderLinkOutcome) => void,
): Promise<T> {
  let result: T;
  try {
    result = await call();
  } catch (error) {
    answered(SETTLED);
    throw error;
  }
  answered(outcome(result));
  return result;
}

const heldViews = new Map<string, FolderView>();
const heldListeners = new Set<() => void>();

function publishHeldView(brainUrl: string, view: FolderView | null): void {
  if (view === null) heldViews.delete(brainUrl);
  else heldViews.set(brainUrl, view);
  for (const listener of heldListeners) listener();
}

function subscribeHeldViews(listener: () => void): () => void {
  heldListeners.add(listener);
  return () => heldListeners.delete(listener);
}

registerBrainScopeReset(() => {
  heldViews.clear();
  for (const listener of heldListeners) listener();
});

export function useHeldFolderView(brainUrl: string): FolderView | null {
  return useSyncExternalStore(
    subscribeHeldViews,
    () => heldViews.get(brainUrl) ?? null,
    () => null,
  );
}

export function useFolderLinkHold(
  brainUrl: string,
  live: FolderView | undefined,
): {
  readonly view: FolderView | undefined;
  readonly hold: FolderLinkHold;
} {
  const [held, setHeld] = useState<{
    readonly view: FolderView;
    readonly outcome: FolderLinkOutcome | null;
  } | null>(null);
  const releasing =
    held !== null && held.outcome !== null && caughtUp(held.outcome, live, held.view);
  if (releasing) setHeld(null);
  const answeredOutcome = held?.outcome ?? null;
  useEffect(() => {
    if (answeredOutcome === null) return;
    const overdue = setTimeout(() => setHeld(null), FOLDER_LINK_CATCH_UP_MS);
    return () => clearTimeout(overdue);
  }, [answeredOutcome]);
  const heldView = held !== null && !releasing ? held.view : null;
  useEffect(() => {
    if (heldView === null) return;
    publishHeldView(brainUrl, heldView);
    return () => publishHeldView(brainUrl, null);
  }, [brainUrl, heldView]);
  const view = heldView ?? live;
  const answered = (outcome: FolderLinkOutcome) =>
    setHeld((current) => (current === null ? current : { ...current, outcome }));
  return {
    view,
    hold: {
      holding: held !== null && !releasing,
      start: () => {
        if (live === undefined) return;
        setHeld((current) => current ?? { view: live, outcome: null });
      },
      settle: () => answered(SETTLED),
      track: (call, outcome) => answeredBy(call, outcome, answered),
    },
  };
}
