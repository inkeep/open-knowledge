import {
  type CommentMentionCandidatesOutcome,
  commentMentionToken,
  peopleFromCandidates,
} from '@inkeep/openknowledge-core/comments-api';
import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import { implement } from '@orpc/server';
import { type LocalCallSemantics, type LocalServerContext, localAdmission } from './implementer.ts';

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
        list: api.comments.mentionCandidates.list.handler(async () => {
          const listed = await deps.listMentionCandidates();
          if (!listed.ok) throw new Error(`Mention candidates could not be read: ${listed.reason}`);
          return {
            candidates: listed.candidates.map((candidate) => ({
              ...candidate,
              mentionToken: commentMentionToken(candidate.userId),
            })),
            people:
              listed.people === undefined
                ? peopleFromCandidates(listed.candidates)
                : [...listed.people],
            peopleComplete: listed.peopleComplete ?? false,
          };
        }),
      },
    },
  };
}
