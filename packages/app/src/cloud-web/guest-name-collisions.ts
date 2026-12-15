import type { GuestWorkspace } from './shared-files';

type NamedGuest = Pick<GuestWorkspace, 'workspaceId' | 'name'>;

export interface GuestNameCollisions {
  readonly sharingIds: ReadonlySet<string>;
  readonly currentSharesName: boolean;
}

export function guestNameCollisions(
  guests: readonly NamedGuest[],
  currentGuest: NamedGuest | null,
): GuestNameCollisions {
  const known = new Map(guests.map((guest) => [guest.workspaceId, guest]));
  if (currentGuest !== null && !known.has(currentGuest.workspaceId)) {
    known.set(currentGuest.workspaceId, currentGuest);
  }
  const counts = new Map<string, number>();
  for (const { name } of known.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  const sharingIds = new Set(
    [...known.values()]
      .filter(({ name }) => (counts.get(name) ?? 0) > 1)
      .map(({ workspaceId }) => workspaceId),
  );
  return {
    sharingIds,
    currentSharesName: currentGuest !== null && sharingIds.has(currentGuest.workspaceId),
  };
}
