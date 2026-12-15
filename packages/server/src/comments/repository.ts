import type { CommentsService } from '@inkeep/openknowledge-core/comments-api';
import type { AuthorizedCommentsOptions, CommentsAuthorityComposition } from './authorization.ts';

interface CommentsRepository {
  readonly generation: 'sqlite-comments-v1';
  readonly store: CommentsService;
}

export interface PersistedCommentsOptions {
  readonly commentsRepository: CommentsRepository;
  readonly commentsAuthority: CommentsAuthorityComposition;
  readonly readPersistedCommentPassages: NonNullable<
    AuthorizedCommentsOptions['readPersistedPassages']
  >;
}
