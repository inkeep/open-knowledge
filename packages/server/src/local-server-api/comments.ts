import {
  type CommentMentionCandidatesOutcome,
  commentMentionToken,
  peopleFromCandidates,
} from '@inkeep/openknowledge-core/comments-api';
import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import { implement } from '@orpc/server';
import { z } from 'zod';
import { keyedListPage, readKeyedListCursor } from '../bounded-list-cursor.ts';
import { type LocalCallSemantics, type LocalServerContext, localAdmission } from './implementer.ts';

const MENTION_LIST = 'mention_candidates_by_name';
const MentionCursorLead = z.tuple([z.literal(MENTION_LIST)]);

export interface LocalCommentsApiDeps {
  listMentionCandidates(): Promise<CommentMentionCandidatesOutcome>;
}

export function createLocalCommentsApi(deps: LocalCommentsApiDeps, semantics: LocalCallSemantics) {
  const api = implement({ comments: localApiContract.comments })
    .$context<LocalServerContext>()
    .use(localAdmission)
    .use(semantics);

  return {
    comments: {
      mentionCandidates: {
        list: api.comments.mentionCandidates.list.handler(async ({ input, errors }) => {
          const cursor = readKeyedListCursor(input.cursor, MentionCursorLead);
          if (cursor.kind === 'malformed')
            throw errors.BAD_REQUEST({
              message: 'Use a nextCursor from the mention candidates list.',
            });
          const listed = await deps.listMentionCandidates();
          if (!listed.ok) throw new Error(`Mention candidates could not be read: ${listed.reason}`);
          const page = keyedListPage(
            listed.candidates,
            {
              after: cursor.after,
              limit: input.limit,
              anchorGone: () =>
                errors.CURSOR_STALE({
                  message: 'The mention candidates changed. List again from the first page.',
                }),
            },
            {
              lead: () => [MENTION_LIST] as const,
              compareLead: () => 0,
              key: ({ displayName, userId }) =>
                `${displayName.replaceAll('\u0000', '\u0000\u0001')}\u0000\u0000${userId}`,
            },
          );
          const items = page.items.map((candidate) => ({
            ...candidate,
            mentionToken: commentMentionToken(candidate.userId),
          }));
          let people = peopleFromCandidates(items);
          if (cursor.after === undefined && listed.people) {
            const later = new Set(listed.candidates.map((person) => person.userId));
            for (const item of items) later.delete(item.userId);
            people = listed.people.filter((person) => !later.has(person.userId));
          }
          return {
            items,
            nextCursor: page.nextCursor,
            ...(input.includeTotalCount ? { totalCount: listed.candidates.length } : {}),
            people,
            peopleComplete: listed.peopleComplete ?? false,
          };
        }),
      },
    },
  };
}
