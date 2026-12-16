import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';

type ListedPerson = PublicApiOutputs['workspaces']['members']['list']['items'][number];

export function pickableWorkspacePeople<T extends Pick<ListedPerson, 'role'>>(
  people: readonly T[],
): T[] {
  return people.filter((person) => person.role !== null);
}

export function pickablePeoplePage(page: {
  readonly items: readonly Pick<ListedPerson, 'role' | 'user'>[];
  readonly nextCursor: null;
}) {
  return { ...page, items: pickableWorkspacePeople(page.items).map(({ user }) => user) };
}
