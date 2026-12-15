import { namedMentionPeople } from '@inkeep/openknowledge-core/comments-api';
import { useLingui } from '@lingui/react/macro';
import { useSyncExternalStore } from 'react';
import {
  lookupWorkspaceMember,
  subscribeWorkspaceMemberAnswers,
  workspaceMemberAnswers,
  workspaceMemberDue,
} from '@/editor/mentions/mention-discovery';
import { useResourceQuery } from '@/lib/data/resource';
import {
  mentionNamePending,
  mentionPeople,
  mentionPeopleAvailability,
  PENDING_MENTION_NAME,
  subscribeMentionPeopleAvailability,
} from '@/lib/data/resources/mention-people';

export interface MentionNames {
  readonly nameOf: (userId: string) => string | undefined;
  readonly deactivated: (userId: string) => boolean;
  readonly pendingFor: (userId: string) => boolean;
}

export function useMentionNames(enabled: boolean): MentionNames {
  const availability = useSyncExternalStore(
    subscribeMentionPeopleAvailability,
    mentionPeopleAvailability,
    mentionPeopleAvailability,
  );
  const { data, fetchStatus } = useResourceQuery(mentionPeople, { enabled });
  const members = useSyncExternalStore(
    subscribeWorkspaceMemberAnswers,
    workspaceMemberAnswers,
    workspaceMemberAnswers,
  );
  const people = new Map(
    data === undefined ? [] : namedMentionPeople(data).map((person) => [person.userId, person]),
  );
  const listPending = mentionNamePending(
    availability,
    data !== undefined,
    fetchStatus === 'fetching',
  );
  const asksWorkspace = (userId: string) =>
    data !== undefined && data.peopleComplete === false && !people.has(userId);
  const personOf = (userId: string) => {
    const listed = people.get(userId);
    if (listed !== undefined || !asksWorkspace(userId)) return listed;
    const entry = members.get(userId);
    if (workspaceMemberDue(entry, Date.now()))
      queueMicrotask(() => void lookupWorkspaceMember(userId));
    const answer = entry?.answer;
    return answer === undefined || answer === null || typeof answer === 'string'
      ? undefined
      : answer;
  };
  return {
    nameOf: (userId) => personOf(userId)?.displayName,
    deactivated: (userId) => personOf(userId)?.removed === true,
    pendingFor: (userId) =>
      listPending || (asksWorkspace(userId) && members.get(userId)?.answer === 'pending'),
  };
}

export function useMentionName(
  enabled: boolean,
  { showLoading = true }: { readonly showLoading?: boolean } = {},
): (userId: string) => string {
  const { t } = useLingui();
  const { nameOf, pendingFor } = useMentionNames(enabled);
  return (userId) =>
    nameOf(userId) ?? (showLoading && pendingFor(userId) ? PENDING_MENTION_NAME : t`Unknown user`);
}
