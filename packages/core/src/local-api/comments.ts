import { z } from 'zod';
import {
  CommentMentionCandidatesResponseSchema,
  mentionCandidatesFilledIn,
} from '../comments/v1-contract.ts';
import { procedure } from '../public-api/define.ts';
import { localServer } from './admission.ts';

const listLocalMentionCandidates = procedure(
  {
    method: 'GET',
    path: '/v1/local/comments/mention-candidates',
    operationId: 'local_comments_mentionCandidates_list',
    summary: 'List the people you can mention in this brain',
    description:
      'Lists people you can mention in a comment. `candidates` includes the local account and people recorded during cloud import. For a cloud brain, use `brains_members_list`.',
    tags: ['Comments'],
  },
  {
    earlierAnswer: mentionCandidatesFilledIn,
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
  .input(z.strictObject({}))
  .output(CommentMentionCandidatesResponseSchema);

export const localCommentsContract = {
  mentionCandidates: { list: listLocalMentionCandidates },
};
