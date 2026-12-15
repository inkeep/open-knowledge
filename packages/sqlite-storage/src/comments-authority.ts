import type {
  CommentsAuthorityComposition,
  CommentsAuthorityResult,
  DocumentPermissionOutcome,
  DocumentPermissionResolver,
} from '@inkeep/openknowledge-server/comments-api';
import type { PrincipalResolver } from '@inkeep/openknowledge-server/kernel';
import type { BrainDb } from './db/contract.ts';

export interface CommentDocumentPermissionsOptions {
  readonly workspaceId: string;
  readonly db: BrainDb;
}

export interface CloudCommentsAuthorityOptions extends CommentDocumentPermissionsOptions {
  readonly origin: string;
  readonly isOriginAllowed?: (origin: string) => boolean;
  readonly resolver: PrincipalResolver;
}

function sameOrigin(request: Request, origin: string): boolean {
  if (new URL(request.url).origin !== origin) return false;
  const declared = request.headers.get('origin');
  return declared === null || declared === origin;
}

export function commentDocumentPermissions(
  options: CommentDocumentPermissionsOptions,
): DocumentPermissionResolver {
  return {
    resolve: async (context, docId): Promise<DocumentPermissionOutcome> => {
      if (context.workspaceId !== options.workspaceId) return { outcome: 'none' };
      try {
        const document = (
          await options.db.query<{ found: number }>(
            `SELECT 1 AS found FROM docs
            WHERE doc_id = ? AND brain_id = ? AND deleted_at IS NULL LIMIT 1`,
            [docId, options.workspaceId],
          )
        ).rows[0];
        return document?.found === 1 ? { outcome: 'edit' } : { outcome: 'none' };
      } catch (cause) {
        return { outcome: 'unavailable', cause };
      }
    },
  };
}

export function createCloudCommentsAuthority(
  options: CloudCommentsAuthorityOptions,
): CommentsAuthorityComposition {
  return {
    resolveAuthority: async (request): Promise<CommentsAuthorityResult> => {
      const declaredOrigin = request.headers.get('origin');
      const admitted = options.isOriginAllowed
        ? options.isOriginAllowed(new URL(request.url).origin) &&
          (declaredOrigin === null || options.isOriginAllowed(declaredOrigin))
        : sameOrigin(request, options.origin);
      if (!admitted) return { outcome: 'forbidden' };
      try {
        const resolution = await options.resolver.resolve({
          transport: 'http',
          headers: Object.fromEntries(request.headers),
        });
        switch (resolution.outcome) {
          case 'anonymous':
            return { outcome: 'anonymous' };
          case 'refused':
            return { outcome: 'refused' };
          case 'unavailable':
            return { outcome: 'unavailable' };
          case 'resolved':
            return {
              outcome: 'resolved',
              context: {
                workspaceId: options.workspaceId,
                actor: { kind: 'principal', id: resolution.principal.id },
              },
            };
        }
      } catch (cause) {
        return { outcome: 'unavailable', cause };
      }
    },
    documents: commentDocumentPermissions(options),
  };
}
