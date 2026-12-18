import { z } from 'zod';
import {
  CommentMentionCandidatesResponseSchema,
  mentionCandidatesFilledIn,
} from '../comments/v1-contract.ts';
import { isPublicApiAnswerObject } from '../public-api/answer.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { IncludeTotalCountSchema } from '../public-api/list-count.ts';
import { CursorSchema, LimitSchema, PAGE_PAGINATION } from '../public-api/schemas.ts';
import { localServer } from './admission.ts';

function earlierMentionPage(answer: unknown): unknown {
  const directory = mentionCandidatesFilledIn(answer);
  if (!isPublicApiAnswerObject(directory) || !('candidates' in directory)) return answer;
  const { candidates, ...rest } = directory;
  return { items: candidates, nextCursor: null, ...rest };
}

const listLocalMentionCandidates = procedure(
  {
    method: 'GET',
    path: '/v1/local/comments/mention-candidates',
    operationId: 'local_comments_mentionCandidates_list',
    summary: 'List the people you can mention in this brain',
    description:
      'Lists people you can mention in a local comment, including those recorded during Cloud import. For a Cloud brain, use `brains_members_list`.',
    tags: ['Comments'],
  },
  {
    earlierAnswer: earlierMentionPage,
    pagination: PAGE_PAGINATION,
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'displayName', direction: 'asc', comparison: 'utf16_code_unit' },
        { field: 'userId', direction: 'asc' },
      ],
    },
    permission: localServer('ingress'),
    stability: 'stable',
    effect: 'read',
  },
)
  .errors(causes('CURSOR_STALE'))
  .input(
    z.strictObject({
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(CommentMentionCandidatesResponseSchema);

export const localCommentsContract = {
  mentionCandidates: { list: listLocalMentionCandidates },
};
