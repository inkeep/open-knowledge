import type {
  CommentMentionCandidate,
  CommentMentionPerson,
} from '@inkeep/openknowledge-core/comments-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { isHiddenPath } from '@inkeep/openknowledge-core/util/doc-name';
import { brainDirectoryScope as currentMentionScope } from '@/lib/brain-directory-scope';
import { getBrainScopeSignal, getShownBrain, registerBrainScopeReset } from '@/lib/brain-scope';
import { isResourceFresh, loadResource, readResource, removeResource } from '@/lib/data/resource';
import {
  candidatesWithWorkspaceAccess,
  mentionPeople,
  needsWorkspaceCandidates,
  workspaceMentionIds,
} from '@/lib/data/resources/mention-people';
import { retryAfterOf } from '@/lib/data/sources';
import { connectPublicApi } from '@/lib/public-api-client';
import { fetchPages, filterPages, type PageItem } from '../extensions/wiki-link-suggestion';
import { getPageListCache } from '../page-list-cache';

export type MentionSuggestion =
  | { kind: 'person'; candidate: CommentMentionCandidate }
  | { kind: 'file'; page: PageItem };

export { brainDirectoryScope as currentMentionScope } from '@/lib/brain-directory-scope';
export {
  MENTION_PEOPLE_REVALIDATE_MS,
  mentionNamePending,
  mentionPeopleAvailability,
  mentionPeopleAvailable,
  PENDING_MENTION_NAME,
  subscribeMentionPeopleAvailability,
} from '@/lib/data/resources/mention-people';

const pendingPages = new Map<string, Promise<PageItem[]>>();
export type WorkspaceMemberAnswer = CommentMentionPerson | null | 'pending' | 'unavailable';

export interface WorkspaceMemberEntry {
  readonly answer: WorkspaceMemberAnswer;
  readonly until: number;
}

const WORKSPACE_MEMBER_ANSWER_MS = 5 * 60_000;
const WORKSPACE_MEMBER_RETRY_MS = 30_000;

const workspaceMemberLookups = new Map<string, Promise<CommentMentionPerson | null | undefined>>();
let workspaceMembers: ReadonlyMap<string, WorkspaceMemberEntry> = new Map();
const workspaceMemberListeners = new Set<() => void>();

function recordWorkspaceMember(userId: string, entry: WorkspaceMemberEntry): void {
  workspaceMembers = new Map(workspaceMembers).set(userId, entry);
  for (const listener of workspaceMemberListeners) listener();
}

export function workspaceMemberAnswers(): ReadonlyMap<string, WorkspaceMemberEntry> {
  return workspaceMembers;
}

export function subscribeWorkspaceMemberAnswers(listener: () => void): () => void {
  workspaceMemberListeners.add(listener);
  return () => workspaceMemberListeners.delete(listener);
}

export function workspaceMemberDue(entry: WorkspaceMemberEntry | undefined, now: number): boolean {
  return entry === undefined || (entry.answer !== 'pending' && now >= entry.until);
}

function forgetWorkspaceMembers(): void {
  workspaceMemberLookups.clear();
  workspaceMembers = new Map();
  for (const listener of workspaceMemberListeners) listener();
}

registerBrainScopeReset(forgetWorkspaceMembers);

export function __resetMentionDirectoryForTests(): void {
  pendingPages.clear();
  forgetWorkspaceMembers();
  removeResource(mentionPeople);
  removeResource(workspaceMentionIds);
}

export function getCachedMentionPages(): PageItem[] | null {
  const snapshot = getPageListCache();
  if (
    !snapshot ||
    snapshot.scope !== currentMentionScope() ||
    !snapshot.pageTitles ||
    !snapshot.pageExtensions
  )
    return null;
  const pages = [...snapshot.pages].flatMap<PageItem>((documentPath) =>
    snapshot.pageExtensions?.has(documentPath)
      ? [
          {
            kind: 'page',
            documentPath,
            title: snapshot.pageTitles?.get(documentPath) ?? documentPath,
          },
        ]
      : [],
  );
  for (const path of [
    ...(snapshot.assetPaths ?? []),
    ...[...(snapshot.filePaths ?? [])].filter((path) => !isHiddenPath(path)),
  ]) {
    pages.push({ kind: 'asset', documentPath: `/${path}`, title: path.split('/').pop() ?? path });
  }
  return pages;
}

export function loadMentionPages(): Promise<PageItem[]> {
  const scope = currentMentionScope();
  const pending = pendingPages.get(scope);
  if (pending) return pending;
  const request = fetchPages().then((pages) => (scope === currentMentionScope() ? pages : []));
  pendingPages.set(scope, request);
  void request
    .finally(() => {
      if (pendingPages.get(scope) === request) pendingPages.delete(scope);
    })
    .catch(() => {});
  return request;
}

export function getCachedMentionPerson(userId: string): CommentMentionPerson | undefined {
  const response = readResource(mentionPeople);
  return response === undefined
    ? undefined
    : response.people.find((person) => person.userId === userId);
}

export function hasCachedMentionPeople(): boolean {
  return readResource(mentionPeople) !== undefined;
}

export function getCachedMentionPeople(): readonly CommentMentionCandidate[] {
  const directory = readResource(mentionPeople);
  if (!directory) return [];
  return needsWorkspaceCandidates(directory)
    ? candidatesWithWorkspaceAccess(directory, readResource(workspaceMentionIds))
    : directory.candidates;
}

export function cachedMentionPeopleFresh(): boolean {
  return isResourceFresh(mentionPeople);
}

export async function loadMentionPeople({
  revalidate = false,
}: {
  revalidate?: boolean;
} = {}): Promise<readonly CommentMentionCandidate[]> {
  const scope = getBrainScopeSignal();
  const directory = await loadResource(mentionPeople, { revalidate });
  if (!directory || scope.aborted) return [];
  if (!needsWorkspaceCandidates(directory)) return directory.candidates;
  const workspaceIds = await loadResource(workspaceMentionIds, { revalidate });
  return scope.aborted ? [] : candidatesWithWorkspaceAccess(directory, workspaceIds);
}

export interface MentionNamingList {
  readonly people: readonly CommentMentionPerson[];
  readonly complete: boolean;
}

// precedent #project-scope-as-one-unit app-wide: holds only failures already reported, so a read shared by many mentions is reported once.
const reportedReadFailures = new WeakSet<object>();

function reportReadFailure(error: unknown): void {
  if (typeof error !== 'object' || error === null || reportedReadFailures.has(error)) return;
  reportedReadFailures.add(error);
  const { source, code } = classifyPublicApiError(error);
  if (source === 'api' && (code === 'FORBIDDEN' || code === 'UNAUTHORIZED')) return;
  console.warn(JSON.stringify({ event: 'ok-mention-people-read-failed', source, code }));
}

export async function loadMentionNamingList(): Promise<MentionNamingList | undefined> {
  try {
    const response = await loadResource(mentionPeople, { revalidate: false });
    return response === undefined
      ? undefined
      : { people: response.people, complete: response.peopleComplete };
  } catch (error) {
    reportReadFailure(error);
    throw error;
  }
}

async function readWorkspaceMember(
  workspaceId: string,
  userId: string,
): Promise<{
  readonly person: CommentMentionPerson | null | undefined;
  readonly retryAfter?: number;
}> {
  let retryAfter: number | undefined;
  const api = await connectPublicApi({
    validation: 'full',
    observe: (response) => {
      retryAfter = retryAfterOf(response);
    },
  });
  if (api === undefined) return { person: undefined };
  try {
    const member = await api.workspaces.members.get({ workspaceId, userId });
    return {
      person: { userId, displayName: member.user.name, removed: member.status === 'removed' },
    };
  } catch (error) {
    const { source, code } = classifyPublicApiError(error);
    if (source === 'api' && code === 'NOT_FOUND') return { person: null };
    reportReadFailure(error);
    return { person: undefined, ...(retryAfter === undefined ? {} : { retryAfter }) };
  }
}

function settledAnswer(
  entry: WorkspaceMemberEntry | undefined,
): CommentMentionPerson | null | undefined {
  return entry === undefined || entry.answer === 'pending' || entry.answer === 'unavailable'
    ? undefined
    : entry.answer;
}

export function lookupWorkspaceMember(
  userId: string,
): Promise<CommentMentionPerson | null | undefined> {
  const shown = getShownBrain();
  if (shown?.kind !== 'cloud') return Promise.resolve(undefined);
  const key = `${currentMentionScope()}:${userId}`;
  const inFlight = workspaceMemberLookups.get(key);
  if (inFlight !== undefined) return inFlight;
  const known = workspaceMembers.get(userId);
  const settled = settledAnswer(known);
  if (known !== undefined && !workspaceMemberDue(known, Date.now()))
    return Promise.resolve(settled);
  if (settled === undefined)
    recordWorkspaceMember(userId, { answer: 'pending', until: Number.POSITIVE_INFINITY });
  const lookup = readWorkspaceMember(shown.brain.workspaceId, userId).then(
    ({ person, retryAfter }) => {
      if (workspaceMemberLookups.get(key) !== lookup) return person;
      workspaceMemberLookups.delete(key);
      if (person !== undefined) {
        recordWorkspaceMember(userId, {
          answer: person,
          until: Date.now() + WORKSPACE_MEMBER_ANSWER_MS,
        });
        return person;
      }
      recordWorkspaceMember(userId, {
        answer: settled === undefined ? 'unavailable' : settled,
        until: Date.now() + (retryAfter ?? WORKSPACE_MEMBER_RETRY_MS),
      });
      return settled;
    },
  );
  workspaceMemberLookups.set(key, lookup);
  return lookup;
}

export async function settledMentionNames(
  userIds: Iterable<string>,
): Promise<ReadonlyMap<string, string>> {
  const response = readResource(mentionPeople);
  if (response === undefined || response.peopleComplete) return new Map();
  const listed = new Set(response.people.map((person) => person.userId));
  const found = await Promise.all(
    [...userIds]
      .filter((userId) => !listed.has(userId))
      .map(async (userId) => [userId, await lookupWorkspaceMember(userId)] as const),
  );
  return new Map(
    found.flatMap(([userId, person]) =>
      person === null || person === undefined ? [] : [[userId, person.displayName] as const],
    ),
  );
}

export function cachedMentionNamingListComplete(): boolean {
  return readResource(mentionPeople)?.peopleComplete === true;
}

export function mentionPersonMatches(person: CommentMentionCandidate, query: string): boolean {
  return `${person.displayName} ${person.email ?? ''}`
    .toLocaleLowerCase()
    .includes(query.toLocaleLowerCase());
}

export function filterMentionSuggestions(
  pages: PageItem[],
  people: readonly CommentMentionCandidate[],
  query: string,
): MentionSuggestion[] {
  const matches = people.filter((person) => mentionPersonMatches(person, query));
  const files = filterPages(
    pages.filter((page) => page.kind !== 'folder'),
    query,
  );
  const peopleCount = Math.min(matches.length, Math.max(4, 8 - files.length));
  const fileCount = Math.min(files.length, 8 - peopleCount);
  return [
    ...matches
      .slice(0, peopleCount)
      .map((candidate): MentionSuggestion => ({ kind: 'person', candidate })),
    ...files.slice(0, fileCount).map((page): MentionSuggestion => ({ kind: 'file', page })),
  ];
}
