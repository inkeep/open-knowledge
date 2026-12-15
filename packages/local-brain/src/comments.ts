import {
  getLogger,
  type PersistedCommentsOptions,
  type Principal,
} from '@inkeep/openknowledge-server';
import {
  commentDocumentPermissions,
  createCommentsService,
  ensureLocalPrincipal,
  readPersistedCommentPassages,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import type { OpenLocalBrain } from './open.ts';

export type LocalBrainComments =
  | PersistedCommentsOptions
  | { readonly commentsRepository?: undefined };

export async function openLocalBrainComments(
  brain: Pick<OpenLocalBrain, 'db' | 'projectId'>,
  loaded: Promise<Principal>,
): Promise<LocalBrainComments> {
  const { db, projectId: brainId } = brain;
  let principal: Principal;
  try {
    principal = await loaded;
    await ensureLocalPrincipal(db, principal);
  } catch (error) {
    getLogger('local-brain').warn(
      { err: error, outcome: 'comments-unavailable' },
      'The local principal could not be loaded; comments are off for this project until it can be',
    );
    return {};
  }
  return {
    commentsRepository: {
      generation: 'sqlite-comments-v1',
      store: createCommentsService({ db, workspaceId: brainId }),
    },
    commentsAuthority: {
      resolveAuthority: () => ({
        outcome: 'resolved',
        context: { workspaceId: brainId, actor: { kind: 'principal', id: principal.id } },
      }),
      documents: commentDocumentPermissions({ db, workspaceId: brainId }),
    },
    readPersistedCommentPassages: (docId, threads) =>
      readPersistedCommentPassages(db, brainId, docId, threads),
  };
}
