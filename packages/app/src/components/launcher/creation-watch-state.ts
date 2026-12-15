import type { BrainAudience } from '@inkeep/openknowledge-core/public-api';

export interface WatchedCreation {
  readonly brainId: string;
  readonly workspaceId: string;
  readonly workspaceAlias: string;
  readonly name: string;
  readonly description: string;
  readonly alias: string;
  readonly audience: BrainAudience;
  readonly phase: 'pending' | 'failed';
}

export type CreationPrefill = Pick<WatchedCreation, 'name' | 'description' | 'audience'>;

export type CreationWatchEvent =
  | { readonly kind: 'accepted'; readonly creation: Omit<WatchedCreation, 'phase'> }
  | { readonly kind: 'failed'; readonly brainId: string }
  | { readonly kind: 'ended'; readonly brainId: string }
  | { readonly kind: 'dismissed'; readonly brainId: string };

export const NO_CREATIONS: readonly WatchedCreation[] = [];

function replaces(existing: WatchedCreation, accepted: Omit<WatchedCreation, 'phase'>): boolean {
  return (
    existing.brainId === accepted.brainId ||
    (existing.phase === 'failed' &&
      existing.workspaceId === accepted.workspaceId &&
      existing.alias === accepted.alias)
  );
}

export function transitionWatchedCreations(
  state: readonly WatchedCreation[],
  event: CreationWatchEvent,
): readonly WatchedCreation[] {
  switch (event.kind) {
    case 'accepted':
      return [
        ...state.filter((creation) => !replaces(creation, event.creation)),
        { ...event.creation, phase: 'pending' },
      ];
    case 'failed':
      return state.some(
        (creation) => creation.brainId === event.brainId && creation.phase === 'pending',
      )
        ? state.map((creation) =>
            creation.brainId === event.brainId ? { ...creation, phase: 'failed' } : creation,
          )
        : state;
    case 'ended':
    case 'dismissed': {
      const ending = event.kind === 'ended' ? 'pending' : 'failed';
      const kept = state.filter(
        (creation) => creation.brainId !== event.brainId || creation.phase !== ending,
      );
      return kept.length === state.length ? state : kept.length === 0 ? NO_CREATIONS : kept;
    }
  }
}

export function failedCreationsIn(
  creations: readonly WatchedCreation[],
  workspaceId: string,
): readonly WatchedCreation[] {
  return creations.filter(
    (creation) => creation.phase === 'failed' && creation.workspaceId === workspaceId,
  );
}

export function failedCreationAt(
  creations: readonly WatchedCreation[],
  workspaceAlias: string,
  alias: string,
): WatchedCreation | undefined {
  return creations.find(
    (creation) =>
      creation.phase === 'failed' &&
      creation.workspaceAlias === workspaceAlias &&
      creation.alias === alias,
  );
}
