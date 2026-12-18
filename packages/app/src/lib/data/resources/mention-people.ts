import {
  CommentMentionDirectorySchema,
  commentMentionToken,
  isUserMentionId,
  mentionCandidatesFilledIn,
} from '@inkeep/openknowledge-core/comments-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { z } from 'zod';
import {
  commentsAvailabilityKnown,
  commentsAvailable,
  subscribeCommentsAvailable,
} from '@/comments/provider';
import { brainCapabilities, isCloudHost, publicApiBrainId } from '@/lib/brain-capabilities';
import { subscribeBrainDirectoryScope } from '@/lib/brain-directory-scope';
import { connectLocalApi } from '@/lib/local-api-client';
import {
  presentedPendingBrain,
  subscribePresentedPendingBrain,
} from '@/lib/pending-brain-presentation';
import { connectPublicApi } from '@/lib/public-api-client';
import { walkEveryPage } from '../page-walk';
import {
  days,
  defineResource,
  type ResourceFetchContext,
  readResourceAgain,
  seconds,
} from '../resource';
import { ResourceError } from '../resource-error';
import { readEveryoneWithBrainAccess, readWorkspaceBrainAccess } from '../settings-reads';
import { retryAfterOf, v1Failure } from '../sources';

export const MENTION_PEOPLE_REVALIDATE_MS = seconds(60);

export const PENDING_MENTION_NAME = '…';

export function mentionPeopleAvailable(): boolean {
  if (presentedPendingBrain() !== null) return false;
  return commentsAvailable() || brainCapabilities().mentionPeopleAtLaunch;
}

export type MentionPeopleAvailability = 'available' | 'unavailable' | 'unknown';

export function mentionPeopleAvailability(): MentionPeopleAvailability {
  if (mentionPeopleAvailable()) return 'available';
  return commentsAvailabilityKnown() ? 'unavailable' : 'unknown';
}

export function mentionNamePending(
  availability: MentionPeopleAvailability,
  listLoaded: boolean,
  firstLoadInFlight: boolean,
): boolean {
  return !listLoaded && (firstLoadInFlight || availability === 'unknown');
}

export function subscribeMentionPeopleAvailability(listener: () => void): () => void {
  const stopComments = subscribeCommentsAvailable(listener);
  const stopScope = subscribeBrainDirectoryScope(listener);
  const stopPending = subscribePresentedPendingBrain(listener);
  return () => {
    stopComments();
    stopScope();
    stopPending();
  };
}

const mentionDirectorySchema = CommentMentionDirectorySchema.extend({
  viewers: CommentMentionDirectorySchema.shape.candidates.optional(),
});
type MentionDirectory = z.output<typeof mentionDirectorySchema>;

const byNameThenId = (
  left: { readonly displayName: string; readonly userId: string },
  right: { readonly displayName: string; readonly userId: string },
) => left.displayName.localeCompare(right.displayName) || left.userId.localeCompare(right.userId);

function unavailable(message: string): ResourceError {
  return new ResourceError(message, { status: null, source: 'client' });
}

type BrainMemberRow = Awaited<ReturnType<typeof readEveryoneWithBrainAccess>>['items'][number];

function mentionPeopleFromMembers(items: readonly BrainMemberRow[]): MentionDirectory {
  const candidates: MentionDirectory['candidates'] = [];
  const viewers: MentionDirectory['candidates'] = [];
  for (const {
    user: { id: userId, name, email },
    role,
  } of items) {
    if (!isUserMentionId(userId)) continue;
    const person = { userId, displayName: name, email, mentionToken: commentMentionToken(userId) };
    if (role === 'editor' || role === 'owner') candidates.push(person);
    else viewers.push(person);
  }
  return {
    candidates: candidates.sort(byNameThenId),
    viewers,
    people: items
      .map(({ user: { id: userId, name } }) => ({ userId, displayName: name, removed: false }))
      .sort(byNameThenId),
    peopleComplete: false,
  };
}

export function needsWorkspaceCandidates(directory: MentionDirectory | undefined): boolean {
  return Boolean(directory?.viewers?.length);
}

export function candidatesWithWorkspaceAccess(
  directory: MentionDirectory,
  workspaceIds: readonly string[] | undefined,
) {
  if (needsWorkspaceCandidates(directory) && workspaceIds === undefined) return [];
  return knownMentionCandidates(directory, workspaceIds);
}

export function knownMentionCandidates(
  directory: MentionDirectory | undefined,
  workspaceIds: readonly string[] | undefined,
) {
  if (!directory) return [];
  if (!directory.viewers?.length || workspaceIds === undefined) return directory.candidates;
  const eligible = new Set(workspaceIds);
  return [
    ...directory.candidates,
    ...directory.viewers.filter(({ userId }) => eligible.has(userId)),
  ].sort(byNameThenId);
}

export async function readMentionPeople(
  accountApi: Parameters<typeof readEveryoneWithBrainAccess>[0]['accountApi'],
  brainId: string,
  signal: AbortSignal | undefined,
): Promise<z.output<typeof CommentMentionDirectorySchema>> {
  const [everyone, workspace] = await Promise.all([
    readEveryoneWithBrainAccess({ accountApi }, brainId, signal),
    readWorkspaceBrainAccess({ accountApi }, brainId, signal),
  ]);
  const directory = mentionPeopleFromMembers(everyone.items);
  return {
    people: directory.people,
    peopleComplete: directory.peopleComplete,
    candidates: candidatesWithWorkspaceAccess(
      directory,
      workspace.items.map(({ user }) => user.id),
    ),
  };
}

async function cloudMembers(
  context: ResourceFetchContext,
  read: typeof readEveryoneWithBrainAccess,
) {
  const brainId = publicApiBrainId();
  if (brainId === null) throw unavailable('No Cloud brain is open');
  let retryAfter: number | undefined;
  const accountApi = await connectPublicApi({
    validation: 'full',
    observe: (response) => {
      retryAfter = retryAfterOf(response);
    },
  });
  if (accountApi === undefined) throw unavailable('No public API client is available');
  try {
    return (await read({ accountApi }, brainId, context.signal)).items;
  } catch (error) {
    if (context.signal.aborted) throw error;
    throw v1Failure('brains.members.list', error, retryAfter);
  }
}

function latestByUserId<Row extends { userId: string }>(rows: Row[]): Row[] {
  const lastIndex = new Map(rows.map(({ userId }, index) => [userId, index]));
  return rows.filter(({ userId }, index) => lastIndex.get(userId) === index);
}

async function localMentionPeople(context: ResourceFetchContext): Promise<MentionDirectory> {
  let retryAfter: number | undefined;
  const api = await connectLocalApi({
    validation: 'full',
    observe: (response) => {
      retryAfter = retryAfterOf(response);
    },
  });
  if (api === undefined) throw unavailable('No local server is available');
  try {
    const readPages = () =>
      walkEveryPage(
        (query) =>
          api.comments.mentionCandidates.list(query.cursor === undefined ? {} : query, {
            signal: context.signal,
          }),
        context.signal,
      );
    let walk = await readPages();
    if (!walk.complete && classifyPublicApiError(walk.cause).cause === 'CURSOR_STALE')
      walk = await readPages();
    if (!walk.complete) throw walk.cause;
    return {
      candidates: latestByUserId(walk.pages.flatMap((page) => page.items)),
      people: latestByUserId(walk.pages.flatMap((page) => page.people)),
      peopleComplete: walk.pages.every((page) => page.peopleComplete),
    };
  } catch (error) {
    if (context.signal.aborted) throw error;
    throw v1Failure('local_comments_mentionCandidates_list', error, retryAfter);
  }
}

export const mentionPeople = defineResource({
  name: 'mention-people',
  version: 4,
  scope: 'project',
  available: mentionPeopleAvailable,
  fresh: MENTION_PEOPLE_REVALIDATE_MS,
  keepInMemory: Number.POSITIVE_INFINITY,
  fetch: async (context) =>
    isCloudHost()
      ? mentionPeopleFromMembers(await cloudMembers(context, readEveryoneWithBrainAccess))
      : localMentionPeople(context),
  persist: {
    maxAge: days(7),
    schema: z.preprocess(mentionCandidatesFilledIn, mentionDirectorySchema),
  },
});

export const workspaceMentionIds = defineResource({
  name: 'workspace-mention-ids',
  version: 1,
  scope: 'project',
  available: mentionPeopleAvailable,
  fresh: MENTION_PEOPLE_REVALIDATE_MS,
  keepInMemory: Number.POSITIVE_INFINITY,
  fetch: async (context) =>
    (await cloudMembers(context, readWorkspaceBrainAccess)).map(({ user }) => user.id),
  persist: {
    maxAge: days(7),
    schema: z.array(z.string()),
  },
});

export function forgetMentionPeople(): void {
  void readResourceAgain(mentionPeople);
  void readResourceAgain(workspaceMentionIds);
}
