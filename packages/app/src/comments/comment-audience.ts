import type { CommentVisibility } from '@inkeep/openknowledge-core/comments-api';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import type { CommentDraftInput } from './comment-draft-repository';

export interface CommentAudience {
  readonly canChoose: boolean;
  readonly defaultVisibility: CommentVisibility;
}

const CLOUD_AUDIENCE: CommentAudience = { canChoose: true, defaultVisibility: 'shared' };
const LOCAL_AUDIENCE: CommentAudience = { canChoose: false, defaultVisibility: 'private' };

export function commentAudience(backendId?: string): CommentAudience {
  const cloud =
    backendId === undefined ? isCloudBrain() : parseCloudServer(backendId) !== undefined;
  return cloud ? CLOUD_AUDIENCE : LOCAL_AUDIENCE;
}

export function commentDraftVisibility(
  audience: CommentAudience,
  saved?: CommentVisibility,
): CommentVisibility {
  return (audience.canChoose ? saved : undefined) ?? audience.defaultVisibility;
}

type DraftValue = CommentDraftInput['value'];

export function normalizeCommentDraftAudience(
  audience: CommentAudience,
  draft: DraftValue,
): DraftValue {
  const visibility = commentDraftVisibility(audience, draft.visibility);
  const mentions =
    visibility === 'private' && draft.mentions.some((mention) => 'userId' in mention)
      ? draft.mentions.filter((mention) => !('userId' in mention))
      : draft.mentions;
  return visibility === draft.visibility && mentions === draft.mentions
    ? draft
    : { ...draft, visibility, mentions };
}
