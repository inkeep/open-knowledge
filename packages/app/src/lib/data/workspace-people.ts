import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';

export type ListedPerson = PublicApiOutputs['workspaces']['members']['list']['items'][number];

export function pickableWorkspacePeople<T extends Pick<ListedPerson, 'role'>>(
  people: readonly T[],
): T[] {
  return people.filter((person) => person.role !== null);
}

export function pickablePeoplePage<T extends Pick<ListedPerson, 'role'>>(page: {
  readonly items: readonly T[];
  readonly nextCursor: null;
}) {
  return { ...page, items: pickableWorkspacePeople(page.items) };
}
